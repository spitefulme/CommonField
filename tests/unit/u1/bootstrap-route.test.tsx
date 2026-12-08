// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { appEntryFixture } from "./app-entry-fixture.js";

const app = appEntryFixture();

afterEach(() => {
  app.unmount();
  cleanup();
  history.replaceState(null, "", "/");
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(async () => {
  history.replaceState(null, "", "/bootstrap");
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ code: "authentication_required" }), {
          status: 401,
        }),
    ),
  );

  await app.mount();
});

test("the private owner entry route lands directly on native first-run setup", async () => {
  expect(
    await screen.findByRole("heading", {
      name: "Set up the first administrator",
    }),
  ).toBeTruthy();
  expect(screen.getByTestId("bootstrap-submit")).toBeTruthy();
});
