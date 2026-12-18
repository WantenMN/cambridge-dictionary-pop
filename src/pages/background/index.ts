import browser from "webextension-polyfill";
import {
  CAMBRIDGE_HOST,
  CLOUDFLARE_CHALLENGE_TEXT,
  FILTER_SELECTORS,
  entrySelector,
  lookupUrl,
  sectionNames,
  type Section,
  parseDefinitionWithDOMParser,
  type ExtractDefinitionResult,
} from "../../shared/cambridge";
import { isValidSelectionText } from "../../shared/text";

// This will be defined by Vite during the build process
declare const process: {
  env: {
    BROWSER: 'chrome' | 'firefox';
  }
};

console.log(`Background script loaded for ${process.env.BROWSER}!`);

interface Message {
  word?: string;
  section?: Section;
  target?: string;
}

const CONTEXT_MENU_ID = "cdp-open-popup";
const api = typeof browser !== "undefined" ? browser : chrome;
const cambridgeReadyWaiters = new Map<number, () => void>();
type ContextMenusApi = typeof browser.contextMenus & {
  getAll?: (
    callback: (items: Array<{ id?: string | number }> | undefined) => void
  ) => void;
  create: (
    createProperties: browser.Menus.CreateCreatePropertiesType,
    callback?: () => void
  ) => string | void;
  onShown?: {
    addListener: (
      callback: (info: browser.Menus.OnShownInfoType) => void
    ) => void;
  };
  refresh?: () => void;
};
const contextMenusApi = api.contextMenus as ContextMenusApi | undefined;

api.runtime.onMessage.addListener((msg: unknown, sender: browser.Runtime.MessageSender) => {
  const message = msg as { type?: string };
  if (message.type !== "cambridge-ready") return;

  const tabId = sender.tab?.id;
  if (!tabId) return;

  const resolveWaiter = cambridgeReadyWaiters.get(tabId);
  if (resolveWaiter) {
    cambridgeReadyWaiters.delete(tabId);
    resolveWaiter();
  }
});

// --- Chrome-specific offscreen document implementation ---
let creating: Promise<void> | null; // A promise that resolves when the offscreen document is created

async function setupOffscreenDocument(path: string) {
  const offscreenUrl = chrome.runtime.getURL(path);
  // @ts-ignore
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [offscreenUrl]
  });

  if (existingContexts.length > 0) {
    return;
  }

  if (creating) {
    await creating;
  } else {
    // @ts-ignore
    creating = chrome.offscreen.createDocument({
      url: path,
      reasons: ['DOM_PARSER'],
      justification: 'to parse HTML content from Cambridge Dictionary',
    });
    await creating;
    creating = null;
  }
}

async function parseDefinitionInOffscreen(html: string): Promise<string> {
  await setupOffscreenDocument('offscreen.html');
  
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.runtime.onMessage.removeListener(messageListener);
      reject(new Error('Offscreen document timed out.'));
    }, 5000);

    const messageListener = (msg: any) => {
      if (msg.type === 'parse-definition-response' && msg.requestId === requestId) {
        clearTimeout(timeout);
        chrome.runtime.onMessage.removeListener(messageListener);
        if (msg.error) {
          reject(new Error(msg.error));
        } else {
          resolve(msg.payload);
        }
      }
    };

    chrome.runtime.onMessage.addListener(messageListener);

    chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'parse-definition',
      data: {
        html,
        requestId,
        entrySelector,
        filterSelectors: FILTER_SELECTORS,
        cambridgeHost: CAMBRIDGE_HOST,
      },
    });
  });
}

async function playAudioInOffscreen(src: string) {
  await setupOffscreenDocument('offscreen.html');
  const result = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'play-audio',
    data: { src },
  });
  if (!result?.playing) throw new Error(result?.error || "Audio playback failed");
}
// --- End of Chrome-specific implementation ---

let firefoxAudio: AudioContext | undefined;
let audioIdleTimer: ReturnType<typeof setTimeout> | undefined;
let pendingAudio = 0;

function releaseFirefoxAudio() {
  if (--pendingAudio > 0) return;
  audioIdleTimer = setTimeout(() => {
    void firefoxAudio?.close();
    firefoxAudio = undefined;
  }, 15000);
}

async function playFirefoxAudio(src: string) {
  const url = new URL(src);
  if (url.origin !== CAMBRIDGE_HOST || !url.pathname.startsWith("/media/")) {
    throw new Error("Invalid Cambridge audio URL");
  }

  // Use the extension's host permission instead of a cross-origin media load.
  const response = await fetch(url, { credentials: "omit" });
  if (!response.ok) throw new Error(`Audio request failed: ${response.status}`);

  const bytes = await response.arrayBuffer();
  clearTimeout(audioIdleTimer);
  const context = firefoxAudio ??= new AudioContext();
  pendingAudio++;
  try {
    if (context.state === "suspended") await context.resume();
    const buffer = await context.decodeAudioData(bytes);
    // Give a cold output device time to wake up before the first syllable.
    // Decoding time counts toward the lead-in. Replays start immediately.
    const startAt = Math.max(context.currentTime, 0.35);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.onended = releaseFirefoxAudio;
    source.start(startAt, 0);
    const delay = startAt - context.currentTime;
    if (delay > 0) await sleep(delay * 1000);
  } catch (error) {
    releaseFirefoxAudio();
    throw error;
  }
}

const waitForTabLoaded = (tabId: number, timeoutMs = 20000): Promise<void> =>
  new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      browser.tabs.onUpdated.removeListener(handleUpdated);
      reject(new Error("Timed out while loading Cambridge page."));
    }, timeoutMs);

    const handleUpdated = (
      updatedTabId: number,
      changeInfo: browser.Tabs.OnUpdatedChangeInfoType
    ) => {
      if (updatedTabId !== tabId) return;
      if (changeInfo.status === "complete") {
        clearTimeout(timeout);
        browser.tabs.onUpdated.removeListener(handleUpdated);
        resolve();
      }
    };

    browser.tabs.onUpdated.addListener(handleUpdated);
  });

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const waitForCambridgeReady = (tabId: number, timeoutMs = 8000): Promise<void> =>
  new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cambridgeReadyWaiters.delete(tabId);
      reject(new Error("Timed out waiting for Cambridge ready signal."));
    }, timeoutMs);

    cambridgeReadyWaiters.set(tabId, () => {
      clearTimeout(timeout);
      resolve();
    });
  });

const tryExtractFromTab = async (tabId: number): Promise<ExtractDefinitionResult> => {
  const response = await browser.tabs.sendMessage(tabId, {
    type: "extract-cambridge-definition",
  }) as ExtractDefinitionResult;
  return response;
};

const extractDefinitionFromTabWithRetry = async (
  tabId: number,
  attempts = 20,
  intervalMs = 500
): Promise<string> => {
  let sawChallenge = false;
  for (let i = 0; i < attempts; i++) {
    try {
      const extracted = await tryExtractFromTab(tabId);
      if (extracted?.ok && extracted.html) {
        return extracted.html;
      }
      if (extracted?.reason === "challenge") {
        sawChallenge = true;
      }
    } catch (error) {
      // The content script may not be ready immediately after tab complete.
    }
    await sleep(intervalMs);
  }

  if (sawChallenge) {
    throw new Error("Cloudflare challenge still present after retries.");
  }
  throw new Error("Definition extraction timed out.");
};

const fetchDefinitionFromCambridgeTab = async (url: string): Promise<string> => {
  const createdTab = await browser.tabs.create({ url, active: false });

  if (!createdTab.id) {
    throw new Error("Failed to create background tab for Cambridge.");
  }

  const tabId = createdTab.id;
  try {
    await waitForTabLoaded(tabId);
    try {
      await waitForCambridgeReady(tabId);
      return await extractDefinitionFromTabWithRetry(tabId, 6, 250);
    } catch {
      return await extractDefinitionFromTabWithRetry(tabId, 10, 250);
    }
  } finally {
    cambridgeReadyWaiters.delete(tabId);
    await browser.tabs.remove(tabId).catch(() => undefined);
  }
};

const fetchDefinition = async (word: string, section: Section): Promise<string> => {
  const url = lookupUrl(word, section);
  const response = await fetch(url, {
    credentials: process.env.BROWSER === "firefox" ? "omit" : "include",
    redirect: "follow",
    headers: {
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
  });
  const sectionRoot = lookupUrl("", section);
  const missingEntry = response.redirected && (
    response.url === sectionRoot ||
    (section !== "Dictionary" && !response.url.startsWith(sectionRoot))
  );
  if (response.status === 404 || missingEntry) {
    return `No ${section.toLowerCase()} entry found.`;
  }
  const html = await response.text();

  if (process.env.BROWSER === 'chrome') {
    return parseDefinitionInOffscreen(html);
  } else {
    if (html.includes(CLOUDFLARE_CHALLENGE_TEXT)) {
      return fetchDefinitionFromCambridgeTab(url);
    }
    return parseDefinitionWithDOMParser(html);
  }
};

let contextMenuSetup: Promise<void> | undefined;
const ensureContextMenu = (): Promise<void> => {
  if (!contextMenusApi?.create || !contextMenusApi.getAll) return Promise.resolve();
  if (contextMenuSetup) return contextMenuSetup;

  contextMenuSetup = new Promise<void>(resolve => {
    contextMenusApi.getAll?.(items => {
      if (items?.some(item => item.id === CONTEXT_MENU_ID)) {
        resolve();
        return;
      }
      contextMenusApi.create({
        id: CONTEXT_MENU_ID,
        title: "Cambridge Dictionary Pop",
        contexts: ["selection"],
      }, () => {
        // Read lastError inside the callback so Chrome considers it handled.
        if (chrome.runtime.lastError) console.debug("Context menu setup:", chrome.runtime.lastError.message);
        resolve();
      });
    });
  });
  return contextMenuSetup;
};

api.runtime.onInstalled.addListener(() => { void ensureContextMenu(); });
api.runtime.onStartup?.addListener(() => { void ensureContextMenu(); });
if (process.env.BROWSER === "chrome") void ensureContextMenu();

contextMenusApi?.onShown?.addListener((info: browser.Menus.OnShownInfoType) => {
  if (!info.menuIds.includes(CONTEXT_MENU_ID)) return;
  const enabled = isValidSelectionText(info.selectionText);
  contextMenusApi.update(CONTEXT_MENU_ID, { enabled });
  contextMenusApi.refresh?.();
});

contextMenusApi?.onClicked?.addListener((info: browser.Menus.OnClickData, tab?: browser.Tabs.Tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID) return;
  if (!tab?.id) return;
  if (!isValidSelectionText(info.selectionText)) return;
  api.tabs.sendMessage(tab.id, { type: "open-popup-from-context-menu" });
});

browser.runtime.onMessage.addListener(
  async (msg: unknown): Promise<{ response: string } | void> => {
    const message = msg as Message & { type?: string; src?: string };
    
    if (message.target === 'offscreen') { // Ignore messages intended for the offscreen document
      return;
    }

    if (message.type === 'play-audio' && message.src) {
      if (process.env.BROWSER === 'chrome') {
        await playAudioInOffscreen(message.src);
      } else {
        await playFirefoxAudio(message.src);
      }
      return { response: "playing" };
    }

    if (!message.word) {
      return { response: "No word provided." };
    }

    try {
      const section = message.section ?? "Dictionary";
      if (!sectionNames.includes(section)) return;
      const processedHtml = await fetchDefinition(message.word, section);
      return { response: processedHtml };
    } catch (error) {
      console.error("Error fetching definition:", error);
      const detail = error instanceof Error ? error.message : "Unknown error";
      return { response: `Error fetching definition: ${detail}` };
    }
  }
);

browser.action.onClicked.addListener(() => {
  browser.runtime.openOptionsPage();
});
