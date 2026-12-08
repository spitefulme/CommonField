// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { BoardActionMenu, LineChoice } from "../../../src/web/teams-board-menu.js";
import { ToolIcon } from "../../../src/web/board-tool-icon.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); document.body.innerHTML = ""; });

function mountMenu(width: number) {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("innerHeight", 900);
  const anchor = document.createElement("button");
  document.body.append(anchor);
  const close = vi.fn();
  render(<BoardActionMenu anchor={anchor} label="Line options" subtitle="Connection" positionKey="one" onClose={close}
    sections={[{ name: "Style", content: <LineChoice title="Pattern" values={["solid", "dash"]} value="solid"
      name={(value) => value} sample={(value) => value} onChange={vi.fn()} /> }]}>
    <button role="menuitem">Delete</button>
  </BoardActionMenu>);
  return close;
}

test("desktop submenu cycles a choice row and returns to its invoker", () => {
  const close = mountMenu(1280);
  const style = screen.getByRole("menuitem", { name: "Style" });
  expect(document.activeElement).toBe(style);
  fireEvent.keyDown(style, { key: "ArrowRight" });
  const solid = screen.getByRole("menuitemradio", { name: "solid" });
  expect(document.activeElement).toBe(solid);
  fireEvent.keyDown(solid, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "dash" }));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(document.activeElement).toBe(style);
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(style, { key: "Tab" });
  expect(close).toHaveBeenCalledWith(false);
});

test("phone sheet traps edge Tab, ignores composing Escape and restores on Escape", () => {
  const close = mountMenu(390);
  const dialog = screen.getByRole("dialog", { name: "Line options" });
  const grip = screen.getByRole("button", { name: "Close" });
  grip.focus();
  fireEvent.keyDown(grip, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Delete" }));
  fireEvent.keyDown(dialog, { key: "Escape", isComposing: true });
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(close).toHaveBeenCalledWith(true);
});

test("single-child icons retain decorative SVG geometry and dimensions", () => {
  const { container } = render(<><ToolIcon name="select" /><ToolIcon name="zoom-out" /><ToolIcon name="check" /></>);
  const icons = [...container.querySelectorAll("svg")];
  expect(icons.map((icon) => [icon.getAttribute("aria-hidden"), icon.getAttribute("viewBox"), icon.getAttribute("width")]))
    .toEqual(Array.from({ length: 3 }, () => ["true", "0 0 24 24", "20"]));
  expect(icons.map((icon) => icon.children.length)).toEqual([1, 1, 1]);
  expect(icons[1]!.querySelector("path")!.getAttribute("d")).toBe("M5 12h14");
});
