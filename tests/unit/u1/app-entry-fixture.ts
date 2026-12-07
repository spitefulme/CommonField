import { act } from "@testing-library/react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeAll, vi } from "vitest";

export function appEntryFixture() {
  let appTree: ReactElement;
  let mountedRoot: Root | undefined;

  beforeAll(async () => {
    // Capture the real entry tree without mounting during module evaluation.
    let captured: ReactNode;
    vi.doMock("react-dom/client", () => ({
      createRoot: () => ({
        render(tree: ReactNode) { captured = tree; },
      }),
    }));
    try {
      await import("../../../src/web/main.js");
      if (!isValidElement(captured)) throw new Error("App entry did not supply a React tree");
      appTree = captured;
    } finally {
      vi.doUnmock("react-dom/client");
    }
  });

  return {
    async mount() {
      if (mountedRoot) throw new Error("App fixture already mounted");
      const container = document.getElementById("root");
      if (!container) throw new Error("App fixture root is missing");
      const root = createRoot(container);
      mountedRoot = root;
      await act(async () => { root.render(appTree); });
    },
    unmount() {
      const root = mountedRoot;
      mountedRoot = undefined;
      if (root) act(() => root.unmount());
    },
  };
}
