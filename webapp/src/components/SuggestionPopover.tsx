import { useLayoutEffect, useRef, type ReactNode, type TouchEvent } from "react";
import { createPortal } from "react-dom";

export default function SuggestionPopover({ anchor, children }: { anchor: HTMLInputElement | null; children: ReactNode }) {
  const popover = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const tap = useRef<{ id: number; x: number; y: number; button: HTMLButtonElement } | null>(null);

  useLayoutEffect(() => {
    const list = popover.current;
    const items = content.current;
    if (!anchor || !list || !items) return;
    const viewport = window.visualViewport;
    const gap = 4;
    const inset = 8;
    let frame = 0;
    const position = () => {
      const anchorRect = anchor.getBoundingClientRect();
      const top = (viewport?.offsetTop ?? 0) + inset;
      const bottom = top + (viewport?.height ?? window.innerHeight) - 2 * inset;
      const left = (viewport?.offsetLeft ?? 0) + inset;
      const visibleWidth = (viewport?.width ?? window.innerWidth) - 2 * inset;
      const width = Math.min(anchorRect.width, visibleWidth);
      list.style.width = `${width}px`;
      list.style.left = `${Math.max(left, Math.min(anchorRect.left, left + visibleWidth - width))}px`;

      const above = Math.max(0, Math.min(bottom, anchorRect.top - gap) - top);
      const below = Math.max(0, bottom - Math.max(top, anchorRect.bottom + gap));
      const preferredHeight = Math.min(items.offsetHeight + 2, 288);
      const opensAbove = below < preferredHeight && above > below;
      const space = opensAbove ? above : below;
      const height = Math.min(preferredHeight, space);
      list.style.top = `${opensAbove ? top + above - height : bottom - below}px`;
      list.style.maxHeight = `${height}px`;
      list.style.visibility = height > 0 ? "visible" : "hidden";
    };
    const schedulePosition = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        position();
      });
    };

    position();
    window.addEventListener("resize", schedulePosition);
    window.addEventListener("scroll", schedulePosition, true);
    viewport?.addEventListener("resize", schedulePosition);
    viewport?.addEventListener("scroll", schedulePosition);
    const observer = new ResizeObserver(schedulePosition);
    observer.observe(anchor);
    observer.observe(items);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedulePosition);
      window.removeEventListener("scroll", schedulePosition, true);
      viewport?.removeEventListener("resize", schedulePosition);
      viewport?.removeEventListener("scroll", schedulePosition);
      observer.disconnect();
    };
  }, [anchor]);

  const startTap = (event: TouchEvent) => {
    const button = (event.target as HTMLElement).closest("button");
    const touch = event.touches[0];
    tap.current = button && event.touches.length === 1
      ? { id: touch.identifier, x: touch.clientX, y: touch.clientY, button }
      : null;
  };

  const moved = (touch?: TouchEvent["touches"][number]) => {
    const start = tap.current;
    return !start || !touch || touch.identifier !== start.id || Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 10;
  };

  const finishTap = (event: TouchEvent) => {
    const start = tap.current;
    const touch = event.changedTouches[0];
    if (start && touch && !moved(touch)) {
      event.preventDefault();
      start.button.click();
    }
    tap.current = null;
  };

  if (!anchor) return null;
  return createPortal(
    <div ref={popover} id={`${anchor.id}-suggestions`} className="suggestion-popover fixed z-[125] touch-pan-y overflow-y-auto overscroll-contain rounded-sm border border-slate-200 bg-white shadow-lg"
      onTouchStart={startTap} onTouchMove={event => { if (moved(event.touches[0])) tap.current = null; }}
      onTouchCancel={() => { tap.current = null; }} onTouchEnd={finishTap}>
      <div ref={content}>{children}</div>
    </div>,
    document.body,
  );
}
