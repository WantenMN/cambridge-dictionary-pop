import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import browser from "webextension-polyfill";

const MARGIN = 20;
const ANDROID_BOTTOM = 48;
const firefoxAndroid = process.env.BROWSER === "firefox" && /Android/i.test(navigator.userAgent);
const MIN_WIDTH = 320;
const MIN_HEIGHT = 240;
const edges = ["n", "s", "w", "e", "nw", "ne", "sw", "se"] as const;
type Action = "move" | (typeof edges)[number];
type Rect = { left: number; top: number; width: number; height: number };
type Gesture = {
  id: number;
  x: number;
  y: number;
  action: Action;
  start: Rect;
  latest?: Rect;
};

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

function viewport() {
  const root = document.documentElement;
  const height = firefoxAndroid
    ? Math.min(root.clientHeight, window.visualViewport?.height ?? window.innerHeight)
    : root.clientHeight;
  return {
    width: Math.max(0, root.clientWidth - 2 * MARGIN),
    height: Math.max(0, height - MARGIN - (firefoxAndroid ? ANDROID_BOTTOM : MARGIN)),
  };
}

function fit(saved?: Rect): Rect {
  const area = viewport();
  const width = clamp(saved?.width ?? 600, MIN_WIDTH, area.width);
  const height = clamp(saved?.height ?? area.height, MIN_HEIGHT, area.height);
  return {
    width, height,
    left: clamp(saved?.left ?? MARGIN, MARGIN, MARGIN + area.width - width),
    top: clamp(saved?.top ?? MARGIN, MARGIN, MARGIN + area.height - height),
  };
}

function adjust({ start, action }: Gesture, dx: number, dy: number): Rect {
  let { left, top, width, height } = start;
  if (action === "move") return fit({ left: left + dx, top: top + dy, width, height });

  const area = viewport();
  const minWidth = Math.min(MIN_WIDTH, area.width);
  const minHeight = Math.min(MIN_HEIGHT, area.height);
  let right = left + width;
  let bottom = top + height;
  if (action.includes("w")) left = clamp(left + dx, MARGIN, right - minWidth);
  if (action.includes("e")) right = clamp(right + dx, left + minWidth, MARGIN + area.width);
  if (action.includes("n")) top = clamp(top + dy, MARGIN, bottom - minHeight);
  if (action.includes("s")) bottom = clamp(bottom + dy, top + minHeight, MARGIN + area.height);
  return { left, top, width: right - left, height: bottom - top };
}

export function PopupFrame({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  const [rect, setRect] = useState<Rect>();
  const preferred = useRef<Rect | undefined>(undefined);
  const gesture = useRef<Gesture | null>(null);

  useEffect(() => {
    let active = true;
    const resize = () => {
      gesture.current = null;
      setRect(fit(preferred.current));
    };
    const restore = async () => {
      try {
        const { popupBounds } = await browser.storage.local.get("popupBounds");
        const saved = popupBounds as Rect | undefined;
        if (saved && [saved.left, saved.top, saved.width, saved.height].every(Number.isFinite)) {
          preferred.current = saved;
        }
      } catch (error) {
        console.warn("Could not restore popup bounds", error);
      }
      if (!active) return;
      resize();
      window.addEventListener("resize", resize);
      if (firefoxAndroid) window.visualViewport?.addEventListener("resize", resize);
    };
    void restore();
    return () => {
      active = false;
      window.removeEventListener("resize", resize);
      if (firefoxAndroid) window.visualViewport?.removeEventListener("resize", resize);
    };
  }, []);

  const begin = (event: PointerEvent<HTMLDivElement>, action: Action) => {
    if (!rect || gesture.current || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = {
      id: event.pointerId, x: event.clientX, y: event.clientY, action, start: rect,
    };
  };

  const finish = (event: PointerEvent) => {
    const drag = gesture.current;
    if (!drag || drag.id !== event.pointerId) return;
    gesture.current = null;
    if (!drag.latest) return;
    preferred.current = drag.latest;
    browser.storage.local.set({ popupBounds: drag.latest }).catch(error =>
      console.warn("Could not save popup bounds", error)
    );
  };

  return (
    <>
      {firefoxAndroid && rect && (
        <button
          type="button"
          aria-label="Close dictionary"
          className="fixed left-0 w-full z-[99999] bg-transparent border-none p-0"
          style={{ top: viewport().height + MARGIN, height: ANDROID_BOTTOM }}
          onClick={onClose}
        />
      )}
      <div
        className="cdp-popup flex flex-col bg-[#222] text-white/90 fixed z-[99999] rounded-lg shadow-xl"
        style={rect ?? { display: "none" }}
        onPointerDown={event => {
          const target = event.target as Element;
          if (target.closest(".cdp-titlebar") && !target.closest("a,button")) begin(event, "move");
        }}
        onPointerMove={event => {
          const drag = gesture.current;
          if (drag?.id === event.pointerId) {
            drag.latest = adjust(drag, event.clientX - drag.x, event.clientY - drag.y);
            setRect(drag.latest);
          }
        }}
        onPointerUp={finish}
        onLostPointerCapture={finish}
      >
        {children}
        {edges.map(edge => (
          <div
            key={edge}
            className={`cdp-resize cdp-resize-${edge}`}
            onPointerDown={event => begin(event, edge)}
          />
        ))}
      </div>
    </>
  );
}
