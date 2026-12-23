import React, { useEffect, useRef, useState } from "react";
import { fitStickyText, type StickyFit } from "./sticky-auto-fit-v1.js";

export const stickyFitBorder = 1;

const layoutText = (text: string) => text.endsWith("\n") ? text + "\u200b" : text;

export function useStickyFit(text: string, width: number, height: number, enabled: boolean): StickyFit {
  const key = JSON.stringify([text, width, height]);
  const measured = useRef(new Map<string, StickyFit>());
  const [state, setState] = useState<{ key: string; fit: StickyFit }>();
  useEffect(() => {
    if (!enabled || !document.fonts) return;
    let alive = true;
    const fit = async () => {
      try {
        const font = await document.fonts.load("400 48px Inter", text);
        if (!alive || !font.length) return;
        let result = measured.current.get(key);
        if (!result) {
          const probe = document.createElement("span");
          probe.className = "teams-sticky-fit-measure";
          probe.dir = "auto";
          probe.textContent = layoutText(text);
          document.body.append(probe);
          try {
            result = fitStickyText(width, height, (size, lineHeight, innerWidth) => {
              probe.style.fontSize = size + "px";
              probe.style.lineHeight = lineHeight + "px";
              probe.style.maxWidth = innerWidth + "px";
              const bounds = probe.getBoundingClientRect();
              return { width: Math.max(bounds.width, probe.scrollWidth), height: bounds.height };
            }, stickyFitBorder);
          } finally {
            probe.remove();
          }
          measured.current.set(key, result);
          if (measured.current.size > 4) measured.current.delete(measured.current.keys().next().value!);
        }
        if (alive) setState({ key, fit: result });
      } catch { /* Continue with the visible overflow fallback. */ }
    };
    void fit();
    const fontsChanged = () => {
      measured.current.clear();
      void fit();
    };
    document.fonts.addEventListener("loadingdone", fontsChanged);
    return () => { alive = false; document.fonts.removeEventListener("loadingdone", fontsChanged); };
  }, [enabled, height, key, text, width]);
  return state?.key === key ? state.fit : fitStickyText(width, height, () => undefined, stickyFitBorder);
}

export function FittedStickyText({ text, fit }: { readonly text: string; readonly fit: StickyFit }) {
  return <span className="teams-sticky-fit-text" data-overflow={fit.overflow || undefined}
    dir="auto" style={{ fontSize: fit.size, lineHeight: fit.lineHeight + "px" }}>{layoutText(text)}</span>;
}
