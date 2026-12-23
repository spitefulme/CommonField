import { expect, it } from "vitest";
import { proposeTextMerge } from "../../../src/web/teams-text-merge.js";

it("preserves shared line occurrences and complementary additions", () => {
  expect(proposeTextMerge("Owners\nAlice", "Owners\nAlice\nBob", "Owners\nAlice\nCarol"))
    .toEqual({ text: "Owners\nAlice\nCarol\nBob", unresolved: false });
  expect(proposeTextMerge("one\none", "one\none\nshared\nlocal", "one\none\nshared\nremote"))
    .toEqual({ text: "one\none\nshared\nremote\nlocal", unresolved: false });
});

it("merges disjoint replacements and retains a trailing newline", () => {
  expect(proposeTextMerge("a\nb\nc\n", "A\nb\nc\n", "a\nb\nC\n"))
    .toEqual({ text: "A\nb\nC\n", unresolved: false });
  expect(proposeTextMerge("a\nb", "a\nMine\nb", "A\nb"))
    .toEqual({ text: "A\nMine\nb", unresolved: false });
});

it("requires explicit review of incompatible edits and missing bases", () => {
  expect(proposeTextMerge("a\nb\nc", "a\nMine\nc", "a\nTheirs\nc"))
    .toEqual({ text: "a\nTheirs\nc", unresolved: true });
  expect(proposeTextMerge(undefined, "mine", "theirs"))
    .toEqual({ text: "theirs", unresolved: true });
  expect(proposeTextMerge("a\nb\nc", "a\nc", "a\n\nc"))
    .toEqual({ text: "a\n\nc", unresolved: true });
});

it("deduplicates the same change but never silently truncates a proposal", () => {
  expect(proposeTextMerge("a\nb", "a\nNew", "a\nNew"))
    .toEqual({ text: "a\nNew", unresolved: false });
  const long = "界".repeat(1999);
  const result = proposeTextMerge("a", "a\n" + long, "a\n" + "x".repeat(10));
  expect(result.text).toContain(long);
  expect(result.text).toContain("x".repeat(10));
});
