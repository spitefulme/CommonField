/// <reference types="vite/client" />
import { beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
const require = createRequire(import.meta.url);
const { decompress } = require("wawoff2") as { decompress(bytes: Uint8Array): Promise<Uint8Array> };
const modules = import.meta.glob("../../../src/board-content/text-layout-v1.ts", { eager: true });
const api = modules["../../../src/board-content/text-layout-v1.ts"] as typeof import("../../../src/board-content/text-layout-v1.js") | undefined;
const names = ["cyrillic-ext", "cyrillic", "greek-ext", "greek", "vietnamese", "latin-ext", "latin"];
let fonts: ArrayBuffer[];
beforeAll(async () => {
  fonts = [];
  for (const subset of names) {
    const input = await readFile(path.join("node_modules/@fontsource/inter/files", `inter-${subset}-400-normal.woff2`));
    fonts.push(Uint8Array.from(await decompress(input)).buffer);
  }
});
const layout = (text: string, width: number) => api?.createTextLayoutV1(fonts)(text, width);

describe("TextLayoutV1 using installed pinned Inter", () => {
  it("fits actual shaped AAAA at 45 and wraps at a quarter less", () => {
    expect(layout("AAAA", 45)).toMatchObject({ fontSize: 16, lineHeight: 24, height: 24, lines: [{ text: "AAAA", widthQ: 180 }] });
    expect(layout("AAAA", 44.75)).toMatchObject({ height: 48, lines: [{ text: "AAA" }, { text: "A" }] });
  });
  it("preserves mandatory, consecutive and trailing LF including original offsets", () => {
    expect(layout("A\n\nB\n", 100)).toMatchObject({ height: 96, lines: [
      { text: "A", start: 0, end: 1 }, { text: "", start: 2, end: 2 },
      { text: "B", start: 3, end: 4 }, { text: "", start: 5, end: 5 },
    ] });
  });
  it("uses one exact fallback advance for an unsupported emoji grapheme", () => {
    expect(layout("👨‍👩‍👧‍👦", 40)).toMatchObject({ lines: [{ text: "👨‍👩‍👧‍👦", widthQ: 64, fallbackCount: 1,
      fallbackRanges: [{ start: 0, end: "👨‍👩‍👧‍👦".length }] }] });
  });
  it("keeps decomposed combining text literal while measuring the shaped cluster", () => {
    expect(layout("e\u0301", 40)).toMatchObject({ lines: [{ text: "e\u0301", widthQ: 37, fallbackCount: 0 }] });
  });
  it("uses legal Unicode breaks and preserves space at break", () => {
    expect(layout("Hello Hello", 45)?.lines.map(({ text }) => text)).toEqual(["Hello ", "Hello"]);
  });
  it("rejects invalid normalized source and nonquarter/out-of-range widths", () => {
    expect(layout("A\rB", 40)).toBeNull();
    expect(layout("A", 39.75)).toBeNull();
    expect(layout("A", 41.1)).toBeNull();
    expect(layout("A", 1600.25)).toBeNull();
  });
  it("makes the mixed geometry world-edge decision from actual wrap height", () => {
    const fit = layout("AAAA", 45);
    const overflow = layout("AAAA", 44.75);
    expect(api?.fitsTextLayoutV1({ x: 10, y: 999976 }, fit!)).toBe(true);
    expect(api?.fitsTextLayoutV1({ x: 10, y: 999976 }, overflow!)).toBe(false);
    const mixed = [
      { id: "sticky", kind: "sticky", x: 0, y: 999700, width: 200, height: 150 },
      { id: "text", kind: "text", x: 250, y: 999976, width: 45, height: 24, text: "AAAA" },
    ] as const;
    const shape = api?.createTextLayoutV1(fonts);
    expect(api?.projectMixedResizeV1?.(mixed, { x: 0, y: 999976 }, 1, shape!)).toMatchObject([
      { width: 200, height: 150 }, { width: 45, height: 24 },
    ]);
    expect(api?.projectMixedResizeV1?.(mixed, { x: 0, y: 999976 }, 44.75 / 45, shape!)).toBeNull();
  });
});

it("refuses a substituted but otherwise valid Inter subset before shaping", async () => {
  const layoutApi = await import("../../../src/board-content/text-layout-v1.js");
  const verify = layoutApi.createVerifiedTextLayoutV1;
  await expect(verify([...fonts.slice(0, -1), fonts[0]!])).rejects.toThrow("text_layout_bundle_mismatch");
  const shape = await verify(fonts);
  expect(shape("AAAA", 45)).toEqual(layout("AAAA", 45));
});
