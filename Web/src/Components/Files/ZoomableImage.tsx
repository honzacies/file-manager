"use client";

import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { Icon } from "../Icon";

const MAX = 8;
const DOUBLE_TAP_MS = 300;
const STEP = 1.6;

interface View {
  scale: number;
  x: number;
  y: number;
}

const FIT: View = { scale: 1, x: 0, y: 0 };

// Fotka v náhledu, kterou jde přiblížit: kolečko myši, dvojklik / dvojí ťuknutí, dva prsty, tlačítka +/−.
// Přiblíženou fotku jde tahat. Posun a měřítko jsou CSS transform kolem středu kontejneru.
export function ZoomableImage({ src, alt, onZoomChange }: { src: string; alt: string; onZoomChange?: (zoomed: boolean) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>(FIT);
  const [animate, setAnimate] = useState(false);
  const viewRef = useRef(view);
  viewRef.current = view;
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ distance: number; scale: number; mid: { x: number; y: number }; view: View } | null>(null);
  const lastTap = useRef(0);
  const moved = useRef(false);

  const zoomed = view.scale > 1.01;
  useEffect(() => onZoomChange?.(zoomed), [zoomed, onZoomChange]);

  // Bod obrazovky → souřadnice vůči středu kontejneru.
  const Local = (clientX: number, clientY: number) => {
    const rect = box.current!.getBoundingClientRect();
    return { x: clientX - rect.left - rect.width / 2, y: clientY - rect.top - rect.height / 2 };
  };

  // Posun omezený tak, aby fotka neodjela z obrazovky (okraj smí dojet nejvýš ke kraji).
  const Clamp = (next: View): View => {
    const scale = Math.min(MAX, Math.max(1, next.scale));
    if (scale === 1) return FIT;
    const element = box.current;
    const image = element?.querySelector("img");
    if (!element || !image) return { ...next, scale };
    const limitX = Math.max(0, (image.offsetWidth * scale - element.clientWidth) / 2);
    const limitY = Math.max(0, (image.offsetHeight * scale - element.clientHeight) / 2);
    return { scale, x: Math.min(limitX, Math.max(-limitX, next.x)), y: Math.min(limitY, Math.max(-limitY, next.y)) };
  };

  // Přiblížení tak, aby bod `at` zůstal pod prstem / kurzorem.
  const ZoomAt = (from: View, scale: number, at: { x: number; y: number }) => {
    const target = Math.min(MAX, Math.max(1, scale));
    const ratio = target / from.scale;
    return Clamp({ scale: target, x: at.x - (at.x - from.x) * ratio, y: at.y - (at.y - from.y) * ratio });
  };

  const Apply = (next: View, smooth: boolean) => {
    setAnimate(smooth);
    setView(next);
  };

  // Kolečko: passive listener by nedovolil zrušit posun stránky → přes addEventListener.
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const OnWheel = (event: WheelEvent) => {
      event.preventDefault();
      const current = viewRef.current;
      // touchpad posílá jemné kroky (i s ctrlKey při roztažení dvěma prsty)
      const factor = Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002));
      Apply(ZoomAt(current, current.scale * factor, Local(event.clientX, event.clientY)), false);
    };
    element.addEventListener("wheel", OnWheel, { passive: false });
    return () => element.removeEventListener("wheel", OnWheel);
  });

  const OnPointerDown = (event: React.PointerEvent) => {
    if ((event.target as HTMLElement).closest("button")) return;
    // tah pokračuje i mimo fotku; zachycení umí selhat (ukazatel mezitím zmizel) → nevadí
    try {
      box.current?.setPointerCapture(event.pointerId);
    } catch {}
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    moved.current = false;
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      gesture.current = { distance: Math.hypot(a.x - b.x, a.y - b.y), scale: viewRef.current.scale, mid: Local((a.x + b.x) / 2, (a.y + b.y) / 2), view: viewRef.current };
    }
  };

  const OnPointerMove = (event: React.PointerEvent) => {
    const previous = pointers.current.get(event.pointerId);
    if (!previous) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (Math.hypot(event.clientX - previous.x, event.clientY - previous.y) > 0) moved.current = true;

    if (pointers.current.size === 2 && gesture.current) {
      const [a, b] = [...pointers.current.values()];
      const start = gesture.current;
      const mid = Local((a.x + b.x) / 2, (a.y + b.y) / 2);
      const zoomedView = ZoomAt(start.view, start.scale * (Math.hypot(a.x - b.x, a.y - b.y) / start.distance), start.mid);
      // posun prstů do strany táhne fotku
      Apply(Clamp({ ...zoomedView, x: zoomedView.x + mid.x - start.mid.x, y: zoomedView.y + mid.y - start.mid.y }), false);
    } else if (pointers.current.size === 1 && viewRef.current.scale > 1) {
      const current = viewRef.current;
      Apply(Clamp({ ...current, x: current.x + event.clientX - previous.x, y: current.y + event.clientY - previous.y }), false);
    }
  };

  const OnPointerUp = (event: React.PointerEvent) => {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.delete(event.pointerId);
    if (pointers.current.size < 2) gesture.current = null;
    // dvojí ťuknutí (dotyk i myš): přiblížit na místo ťuknutí / zpět na celou fotku
    if (pointers.current.size === 0 && !moved.current) {
      const now = Date.now();
      if (now - lastTap.current < DOUBLE_TAP_MS) {
        lastTap.current = 0;
        const current = viewRef.current;
        Apply(current.scale > 1.01 ? FIT : ZoomAt(current, 2.5, Local(event.clientX, event.clientY)), true);
      } else lastTap.current = now;
    }
  };

  const Step = (factor: number) => Apply(ZoomAt(viewRef.current, viewRef.current.scale * factor, { x: 0, y: 0 }), true);

  return (
    <div
      ref={box}
      className={`relative flex h-full w-full touch-none items-center justify-center overflow-hidden select-none ${zoomed ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in"}`}
      onPointerDown={OnPointerDown}
      onPointerMove={OnPointerMove}
      onPointerUp={OnPointerUp}
      onPointerCancel={OnPointerUp}
    >
      <img
        src={src}
        alt={alt}
        draggable={false}
        className={`max-h-full max-w-full object-contain will-change-transform ${animate ? "transition-transform duration-200 ease-out" : ""}`}
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
      />
      <div className="absolute bottom-2 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full bg-black/60 p-1 text-white backdrop-blur">
        <button type="button" onClick={() => Step(1 / STEP)} disabled={!zoomed} aria-label={t("Zoom out", "Oddálit")} className="grid size-8 place-items-center rounded-full outline-none hover:bg-white/15 focus-visible:ring-2 focus-visible:ring-white disabled:opacity-40">
          <Icon name="remove" className="text-[20px]" />
        </button>
        <button
          type="button"
          onClick={() => Apply(FIT, true)}
          disabled={!zoomed}
          aria-label={t("Fit to screen", "Celá fotka")}
          className="min-w-12 rounded-full px-2 text-xs font-medium tabular-nums outline-none hover:bg-white/15 focus-visible:ring-2 focus-visible:ring-white disabled:hover:bg-transparent"
        >
          {Math.round(view.scale * 100)} %
        </button>
        <button type="button" onClick={() => Step(STEP)} disabled={view.scale >= MAX} aria-label={t("Zoom in", "Přiblížit")} className="grid size-8 place-items-center rounded-full outline-none hover:bg-white/15 focus-visible:ring-2 focus-visible:ring-white disabled:opacity-40">
          <Icon name="add" className="text-[20px]" />
        </button>
      </div>
    </div>
  );
}
