import { useEffect, useMemo, useRef, useState } from "react";
import ReactDOM from "react-dom/client";
import browser from "webextension-polyfill";
import DOMPurify from "dompurify";
import { CAMBRIDGE_HOST, lookupUrl, sections, sectionNames, type Section } from "../../shared/cambridge";
import { PopupFrame } from "./popup-frame";

interface BackgroundResponse {
  response: string;
}

interface HistoryItem {
  word: string;
  section: Section;
}

interface AppProps {
  initialWord: string;
  onClose: () => void;
  onDisplayedWordChange: (word: string) => void;
}

const App = ({ initialWord, onClose, onDisplayedWordChange }: AppProps) => {
  const [history, setHistory] = useState<HistoryItem[]>([
    { word: initialWord, section: "Dictionary" },
  ]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const { word, section } = history[historyIndex];
  const [searchTerm, setSearchTerm] = useState(initialWord);
  const cache = useRef(new Map<string, string>());
  const url = lookupUrl(word, section);
  const [result, setResult] = useState<{ url: string; html: string }>();
  const html = result?.url === url ? result.html : cache.current.get(url);

  const markup = useMemo(() => ({
    __html: DOMPurify.sanitize(html ?? "", {
      ADD_ATTR: ["target", "data-audio-src"],
    }),
  }), [html]);

  const navigate = (term: string, nextSection = section) => {
    const next = term.trim();
    if (!next || (next === word && nextSection === section)) return;
    setHistory([...history.slice(0, historyIndex + 1), { word: next, section: nextSection }]);
    setHistoryIndex(historyIndex + 1);
    setSearchTerm(next);
  };

  const goTo = (index: number) => {
    setHistoryIndex(index);
    setSearchTerm(history[index].word);
  };

  useEffect(() => {
    onDisplayedWordChange(word);
    if (cache.current.has(url)) return;
    let active = true;
    const load = async () => {
      try {
        const { response } = await browser.runtime.sendMessage({ word, section }) as BackgroundResponse;
        if (!active) return;
        cache.current.set(url, response);
        setResult({ url, html: response });
      } catch {
        if (active) setResult({ url, html: "Could not load this entry." });
      }
    };
    void load();
    return () => { active = false; };
  }, [word, section, url, onDisplayedWordChange]);

  const handleSearch = () => navigate(searchTerm);

  const playedAudio = useRef(new Set<string>());

  const handleContentClick = async (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const anchor = target.closest("a");

    if (anchor) {
      for (const name of sectionNames) {
        const prefix = CAMBRIDGE_HOST + sections[name];
        if (!anchor.href.startsWith(prefix)) continue;
        const slug = anchor.href.slice(prefix.length).split(/[?#]/)[0];
        if (!slug || slug.includes("/")) break;
        const term = decodeURIComponent(slug);
        event.preventDefault();
        navigate(term, name);
        return;
      }
    }

    if (
      target.classList.contains("i-volume-up") &&
      target.hasAttribute("data-audio-src")
    ) {
      const audioSrc = target.getAttribute("data-audio-src");
      if (audioSrc && !target.hasAttribute("aria-busy")) {
        if (!playedAudio.current.has(audioSrc)) {
          target.setAttribute("aria-busy", "true");
        }
        try {
          const result = await browser.runtime.sendMessage({
            type: "play-audio", src: audioSrc,
          }) as BackgroundResponse | undefined;
          if (result?.response === "playing") playedAudio.current.add(audioSrc);
        } catch (error) {
          playedAudio.current.delete(audioSrc);
          console.error("Audio playback failed", error);
        } finally {
          target.removeAttribute("aria-busy");
        }
      }
    }
  };

  return (
    <PopupFrame onClose={onClose}>
      <div className="flex flex-col shrink-0 sticky top-0 z-10 border-b border-[#393939]!">
        <div className="cdp-titlebar flex justify-between items-center">
          <h2 className="truncate text-2xl! m-4! p-0!">
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
            >
              {word}
            </a>
          </h2>
          <div className="flex items-center shrink-0">
            <NavButton onClick={() => goTo(historyIndex - 1)} disabled={historyIndex === 0} direction="back" />
            <NavButton
              onClick={() => goTo(historyIndex + 1)}
              disabled={historyIndex === history.length - 1}
              direction="forward"
            />
            <CloseButton onClick={onClose} />
          </div>
        </div>
        <div className="flex items-center p-2 pt-0">
          <SearchInput
            value={searchTerm}
            onChange={setSearchTerm}
            onSearch={handleSearch}
          />
          <SearchButton onClick={handleSearch} />
        </div>
        <div className="cdp-sections" role="group" aria-label="Search in">
          {sectionNames.map(name => (
            <button key={name} aria-pressed={name === section}
              onClick={() => navigate(searchTerm.trim() || word, name)}>
              {name}
            </button>
          ))}
        </div>
      </div>
      <div
        key={url}
        className="cdp-results p-4 overflow-y-auto flex-grow"
        onClick={handleContentClick}
      >
        {html === undefined ? (
          <p className="mb-0 leading-relaxed text-sm cdp-content-fade-in">
            Loading...
          </p>
        ) : (
          <div className="cdp-content-fade-in" dangerouslySetInnerHTML={markup} />
        )}
      </div>
    </PopupFrame>
  );
};

const NavButton = ({
  onClick,
  disabled,
  direction,
}: {
  onClick: () => void;
  disabled: boolean;
  direction: "back" | "forward";
}) => (
  <button
    onClick={onClick}
    disabled={disabled}
    className={`bg-transparent border-none flex justify-center items-center cursor-pointer p-2 m-2! rounded-full w-8 h-8 transition-colors duration-200 ${
      disabled
        ? "text-zinc-500 cursor-not-allowed"
        : "hover:text-zinc-300 hover:bg-zinc-700"
    }`}
  >
    <svg
      xmlns="http://www.w3.org/2000/svg"
      fill="none"
      viewBox="0 0 24 24"
      strokeWidth={1.5}
      stroke="currentColor"
      className="w-5 h-5"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d={
          direction === "back"
            ? "M10.5 19.5L3 12m0 0l7.5-7.5M3 12h18"
            : "M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3"
        }
      />
    </svg>
  </button>
);

const CloseButton = ({ onClick }: { onClick: () => void }) => (
  <button
    className="bg-transparent border-none flex justify-center items-center cursor-pointer hover:text-zinc-300 p-2 m-2! rounded-full w-8 h-8 hover:bg-zinc-700 transition-colors duration-200"
    onClick={onClick}
  >
    <svg
      xmlns="http://www.w3.org/2000/svg"
      fill="none"
      viewBox="0 0 24 24"
      strokeWidth={1.5}
      stroke="currentColor"
      className="w-6 h-6"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M6 18L18 6M6 6l12 12"
      />
    </svg>
  </button>
);

const SearchInput = ({
  value,
  onChange,
  onSearch,
}: {
  value: string;
  onChange: (value: string) => void;
  onSearch: () => void;
}) => (
  <input
    type="text"
    value={value}
    onChange={(e) => onChange(e.target.value)}
    onKeyDown={(e) => {
      if (e.key === "Enter") {
        onSearch();
      }
    }}
    className="flex-grow h-8 px-2 rounded-md border min-w-0 border-zinc-700! bg-zinc-800! text-white/90! focus:outline-none focus:border-blue-500!"
    placeholder="Search for a new word..."
  />
);

const SearchButton = ({ onClick }: { onClick: () => void }) => (
  <button
    onClick={onClick}
    className="ml-2! h-8 px-3 bg-zinc-700 hover:bg-zinc-600 text-white/90 rounded-md transition-colors duration-200"
  >
    Search
  </button>
);

export interface PopupUIManager {
  showPopup: (word: string) => void;
  closePopup: () => void;
  isPopupOpen: () => boolean;
}

interface CreatePopupUIManagerOptions {
  popupId: string;
  stylesText: string;
}

export const createPopupUIManager = ({
  popupId,
  stylesText,
}: CreatePopupUIManagerOptions): PopupUIManager => {
  let popupRoot: ReactDOM.Root | null = null;
  let isPopupOpen = false;
  let currentDisplayedWordInPopup = "";
  const handleDisplayedWordChange = (nextWord: string) => {
    currentDisplayedWordInPopup = nextWord;
  };

  const closePopup = () => {
    isPopupOpen = false;
    document.getElementById(popupId)?.remove();
    popupRoot?.unmount();
    popupRoot = null;
    currentDisplayedWordInPopup = "";
  };

  const createPopupContainer = (): HTMLDivElement => {
    let popupContainer = document.getElementById(popupId) as HTMLDivElement | null;
    if (!popupContainer) {
      popupContainer = document.createElement("div");
      popupContainer.id = popupId;
      document.body.appendChild(popupContainer);
    }
    return popupContainer;
  };

  const showPopup = (word: string) => {
    if (isPopupOpen && word === currentDisplayedWordInPopup) {
      return;
    }
    // Mark immediately so repeated triggers for the same word do not rerun fetch effect.
    currentDisplayedWordInPopup = word;

    const popupHost = createPopupContainer();
    popupHost.style.display = "block";

    let shadowRoot = popupHost.shadowRoot;
    let appContainer: HTMLDivElement;

    if (!shadowRoot) {
      shadowRoot = popupHost.attachShadow({ mode: "open" });

      const styleSheet = document.createElement("style");
      styleSheet.textContent = stylesText;
      shadowRoot.appendChild(styleSheet);

      appContainer = document.createElement("div");
      shadowRoot.appendChild(appContainer);
    } else {
      appContainer = shadowRoot.querySelector("div") as HTMLDivElement;
    }

    if (!popupRoot) {
      popupRoot = ReactDOM.createRoot(appContainer);
    }

    popupRoot.render(
      <App
        key={word}
        initialWord={word}
        onClose={closePopup}
        onDisplayedWordChange={handleDisplayedWordChange}
      />,
    );
    isPopupOpen = true;
  };

  return {
    showPopup,
    closePopup,
    isPopupOpen: () => isPopupOpen,
  };
};
