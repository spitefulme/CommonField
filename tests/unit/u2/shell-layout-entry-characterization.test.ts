import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../../src/board-content/text-layout-v1.js", () => ({
  interRegularSubsets: ["latin", "latin-ext"],
  createVerifiedTextLayoutV1: (buffers: ArrayBuffer[]) => ({ buffers }),
  fitsTextLayoutV1: vi.fn(),
  projectMixedResizeV1: vi.fn(),
}));

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

test("layout entry shares its in-flight promise and keeps same-origin subset requests", async () => {
  const fetch = vi.fn(async () => new Response(new Uint8Array([1, 2])));
  vi.stubGlobal("fetch", fetch);
  const { loadTextLayoutV1 } = await import("../../../src/web/text-layout-v1-entry.js");
  const first = loadTextLayoutV1();
  expect(loadTextLayoutV1()).toBe(first);
  await first;
  expect(loadTextLayoutV1()).toBe(first);
  expect(fetch.mock.calls).toEqual([
    ["/text-layout/latin.ttf", { credentials: "same-origin" }],
    ["/text-layout/latin-ext.ttf", { credentials: "same-origin" }],
  ]);
});

test("layout entry clears a rejected shared promise and retries the complete bundle", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const { loadTextLayoutV1 } = await import("../../../src/web/text-layout-v1-entry.js");
  const rejected = loadTextLayoutV1();
  expect(loadTextLayoutV1()).toBe(rejected);
  await expect(rejected).rejects.toThrow("text_layout_bundle_unavailable");
  fetch.mockImplementation(async () => new Response(new Uint8Array([1, 2])));
  const retry = loadTextLayoutV1();
  expect(retry).not.toBe(rejected);
  await retry;
  expect(fetch).toHaveBeenCalledTimes(4);
});
