// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import {
  TeamsCanvas,
  TeamsCanvasSessionView,
  type TeamsCanvasSnapshot,
  type PendingGeometry,
  type PhoneChromeActions,
} from "../../../src/web/teams-canvas.js";

const snapshot: TeamsCanvasSnapshot = {
  contract: "teams-v1",
  board: {
    boardId: "board",
    teamId: "team",
    title: "Characterization",
    lifecycle: "live",
    lifecycleRevision: "1",
  },
  snapshotRevision: "1",
  eventCursor: "1",
  deleted: [],
  objects: [
    {
      id: "note",
      boardId: "board",
      kind: "sticky",
      text: "Alpha",
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      colour: "yellow",
      creationAspectRatio: { a: 1, b: 1 },
      version: "1",
      fields: [{ id: "note", field: "text", revision: "1", head: "text-head" }],
    },
  ],
  connectors: [
    {
      id: "link",
      boardId: "board",
      start: { kind: "free", point: { x: 150, y: 100 } },
      end: { kind: "free", point: { x: 350, y: 100 } },
      route: "straight",
      bends: [],
      width: 3,
      style: "dotted",
      startTip: "circle",
      endTip: "filled-triangle",
      lineJumps: true,
      zOrderKey: "1",
      version: "1",
      fields: [],
    },
  ],
};
afterEach(cleanup);

it("accepts omitted and explicitly undefined optional DTO and renderer values", () => {
  type Props = React.ComponentProps<typeof TeamsCanvas>;
  type OptionalProps = Omit<Props, "snapshot" | "saveControls">;
  expectTypeOf<Record<never, never>>().toExtend<OptionalProps>();
  expectTypeOf<{
    [K in keyof Required<OptionalProps>]: undefined;
  }>().toExtend<OptionalProps>();
  type SessionProps = Omit<
    React.ComponentProps<typeof TeamsCanvasSessionView>,
    "view" | "saveControls"
  >;
  expectTypeOf<Record<never, never>>().toExtend<SessionProps>();
  expectTypeOf<{
    [K in keyof Required<SessionProps>]: undefined;
  }>().toExtend<SessionProps>();
  expectTypeOf<{ snapshot: TeamsCanvasSnapshot }>().toExtend<Props>();
  expectTypeOf<{
    snapshot: TeamsCanvasSnapshot;
    onEdit: undefined;
    boardShell: undefined;
    remoteCursors: {
      connectionId: string;
      displayName: string;
      cursor: undefined;
    }[];
  }>().toExtend<Props>();
  type Connector = TeamsCanvasSnapshot["connectors"][number];
  expectTypeOf<Connector["sceneRank"]>().toEqualTypeOf<string | undefined>();
  expectTypeOf<Pick<Connector, "sceneRank">>().toEqualTypeOf<
    Readonly<Partial<{ sceneRank: string | undefined }>>
  >();
  type Box = NonNullable<PendingGeometry["boxes"]>[number];
  expectTypeOf<Pick<Box, "layout">>().toEqualTypeOf<
    Partial<{ layout: Box["layout"] }>
  >();
  expectTypeOf<Pick<PhoneChromeActions, "invite">>().toEqualTypeOf<
    Partial<{ invite: PhoneChromeActions["invite"] }>
  >();
  expectTypeOf<{
    id: string;
    boardId: string;
    kind: "sticky";
    revision: string;
    fields: undefined;
  }>().toExtend<TeamsCanvasSnapshot["deleted"][number]>();
  render(
    <TeamsCanvas
      snapshot={snapshot}
      onEdit={undefined}
      boardShell={undefined}
    />,
  );
  expect(
    screen.getByRole("button", { name: "Select sticky Alpha" }),
  ).toBeTruthy();
});

it("preserves viewport keyboard placement and Escape through the real keyboard journey", () => {
  const add = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onAddSticky={add} />);
  const canvas = screen.getByTestId("canvas");
  fireEvent.keyDown(canvas, { key: "n" });
  expect(document.activeElement).toBe(canvas);
  fireEvent.keyDown(canvas, { key: "Escape" });
  fireEvent.keyDown(canvas, { key: "Enter" });
  expect(add).not.toHaveBeenCalled();
  fireEvent.keyDown(canvas, { key: "n" });
  fireEvent.keyDown(canvas, { key: "Enter" });
  expect(add).toHaveBeenCalledExactlyOnceWith({ x: 0, y: 0 });
  expect(
    screen.getByRole("button", { name: "Select" }).getAttribute("aria-pressed"),
  ).toBe("true");
});

it("preserves object, connector head and focus identity across an unrelated snapshot cut", () => {
  const { container, rerender } = render(
    <TeamsCanvas snapshot={snapshot} boardShell />,
  );
  const note = screen.getByRole("button", { name: "Select sticky Alpha" });
  const link = screen.getByRole("button", {
    name: "Connection from free point to free point",
  });
  const svg = link.parentElement!;
  const circle = svg.querySelector("circle")!;
  const tip = svg.querySelector("path[stroke-linejoin]")!;
  note.focus();
  fireEvent.click(note);
  rerender(
    <TeamsCanvas
      snapshot={{
        ...snapshot,
        eventCursor: "2",
        objects: [...snapshot.objects],
      }}
      boardShell
    />,
  );
  expect(screen.getByRole("button", { name: "Select sticky Alpha" })).toBe(
    note,
  );
  expect(
    screen.getByRole("button", {
      name: "Connection from free point to free point",
    }),
  ).toBe(link);
  expect(svg.querySelector("circle")).toBe(circle);
  expect(svg.querySelector("path[stroke-linejoin]")).toBe(tip);
  expect(note.getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(note);
  expect(container.querySelector("path[stroke-dasharray='1 4']")).toBeTruthy();
});

it.each(["z", "Z", "y"])(
  "preserves history dispatch for the %s keyboard journey",
  (key) => {
    const Undo = vi.fn(),
      Redo = vi.fn();
    render(
      <TeamsCanvas snapshot={snapshot} boardShell history={{ Undo, Redo }} />,
    );
    fireEvent.keyDown(screen.getByTestId("canvas"), {
      key,
      ctrlKey: true,
      shiftKey: key === "Z",
    });
    expect(Undo).toHaveBeenCalledTimes(key === "z" ? 1 : 0);
    expect(Redo).toHaveBeenCalledTimes(key === "z" ? 0 : 1);
  },
);

it("closes target picking from its focused drawer heading without leaking a canvas shortcut", () => {
  render(
    <TeamsCanvas
      snapshot={snapshot}
      boardShell
      onConnector={vi.fn()}
      onAddSticky={vi.fn()}
    />,
  );
  const note = screen.getByRole("button", { name: "Select sticky Alpha" });
  fireEvent.keyDown(note, { key: "F10", shiftKey: true });
  fireEvent.click(screen.getByRole("menuitem", { name: "Connect to…" }));
  const heading = screen.getByRole("heading", {
    name: "Objects on this board",
  });
  expect(document.activeElement).toBe(heading);
  fireEvent.keyDown(heading, { key: "n" });
  expect(
    screen.getByRole("button", { name: "Select" }).getAttribute("aria-pressed"),
  ).toBe("true");
  fireEvent.keyDown(heading, { key: "Escape" });
  expect(
    screen.queryByRole("complementary", { name: "Objects on this board" }),
  ).toBeNull();
  expect(document.activeElement).toBe(note);
});

it("cycles actual route-handle focus and opens contextual options from the endpoint keyboard journey", () => {
  render(<TeamsCanvas snapshot={snapshot} boardShell onConnector={vi.fn()} />);
  const link = screen.getByRole("button", {
    name: "Connection from free point to free point",
  });
  fireEvent.keyDown(link, { key: "Enter" });
  const start = screen.getByRole("button", { name: "Start endpoint" });
  const end = screen.getByRole("button", { name: "End endpoint" });
  expect(document.activeElement).toBe(start);
  end.focus();
  fireEvent.keyDown(end, { key: "Tab" });
  expect(document.activeElement).toBe(start);
  fireEvent.keyDown(start, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(end);
  fireEvent.keyDown(end, { key: "F10", shiftKey: true });
  expect(screen.getByRole("menu", { name: "Line options" })).toBeTruthy();
  expect(document.activeElement).toBe(
    screen.getByRole("menuitem", { name: "Style" }),
  );
});

it("retains the full sticky accessible description independently of its shortened label", () => {
  const text =
    "A long sticky note whose complete description must stay available";
  render(
    <TeamsCanvas
      snapshot={{ ...snapshot, objects: [{ ...snapshot.objects[0]!, text }] }}
      boardShell
    />,
  );
  const note = screen.getByRole("button", {
    name: `Select sticky ${text.slice(0, 30)}`,
  });
  const description =
    note.getAttribute("aria-description") ??
    document.getElementById(note.getAttribute("aria-describedby") ?? "")
      ?.textContent;
  expect(description).toBe(text);
  expect(note.textContent).toContain(text);
});
