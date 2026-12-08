// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useStickyFit } from "../../../src/web/teams-sticky-fit.js";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
it("remeasures identical text and dimensions when a new font changes layout metrics", async () => {
  const fonts = Object.assign(new EventTarget(), { load: async () => [{}] });
  const previous = Object.getOwnPropertyDescriptor(document, "fonts");
  Object.defineProperty(document, "fonts", { value: fonts, configurable: true });
  let metric = 1;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const size = Number.parseFloat(this.style.fontSize);
    return { width: size * metric * 2, height: size * metric } as DOMRect;
  });
  const Note = () => <output>{useStickyFit("Fixture", 126, 126, true).size}</output>;
  try {
    const view = render(<Note />);
    await act(async () => {});
    expect(view.container.textContent).toBe("48");
    metric = 4;
    await act(async () => { fonts.dispatchEvent(new Event("loadingdone")); });
    expect(view.container.textContent).toBe("12");
  } finally {
    cleanup();
    if (previous) Object.defineProperty(document, "fonts", previous);
    else Reflect.deleteProperty(document, "fonts");
  }
});
