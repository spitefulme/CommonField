import { expect, expectTypeOf, it } from "vitest";
import type React from "react";
import type {
  TeamsBoardTransport,
  Draft,
  GeometryDraft,
  VisibleDraft,
} from "../../../src/web/teams-transport.js";

type TransportOptionalDraft = Partial<{
  competingEditor: string | undefined;
  proof: Draft["proof"];
  renewal: ReturnType<typeof setTimeout> | undefined;
  autosave: ReturnType<typeof setTimeout> | undefined;
  editedAt: number | undefined;
  composing: boolean | undefined;
  finishing: boolean | undefined;
  rejectedText: string | undefined;
  discarding: boolean | undefined;
  interruptedComposition: boolean | undefined;
}>;

it("transport optional mutable state accepts omission and explicit undefined without losing field domains", () => {
  expectTypeOf<
    Pick<Draft, keyof TransportOptionalDraft>
  >().toEqualTypeOf<TransportOptionalDraft>();
  expectTypeOf<
    Pick<VisibleDraft, "competingEditor" | "finishing">
  >().toEqualTypeOf<
    Partial<{
      competingEditor: string | undefined;
      finishing: boolean | undefined;
    }>
  >();
  expectTypeOf<Pick<GeometryDraft, "boxes">>().toEqualTypeOf<
    Partial<{ boxes: GeometryDraft["boxes"] }>
  >();
  expectTypeOf<
    Pick<React.ComponentProps<typeof TeamsBoardTransport>, "cameraKey">
  >().toEqualTypeOf<Partial<{ cameraKey: string | undefined }>>();
  const omitted: TransportOptionalDraft = {};
  const explicit: TransportOptionalDraft = {
    proof: undefined,
    composing: undefined,
  };
  expect(Object.keys(omitted)).toEqual([]);
  expect(explicit).toHaveProperty("proof", undefined);
  explicit.composing = true;
  explicit.composing = undefined;
  expect(explicit).toHaveProperty("composing", undefined);
});
