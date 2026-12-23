import { describe, expect, it } from "vitest";
import { decodeTeamsPresenceInput, dualProofProfile } from "../../../src/collaboration/teams-protocol.js";

const decode = (wire: string, profile = dualProofProfile) => decodeTeamsPresenceInput(profile, wire);

describe("C08 presence ingress", () => {
  it("decodes bounded coordinates, exact editor candidate or cursor clearing", () => {
    const editingObjectId = "aaaaaaaa-0000-4000-8000-000000000001";
    const input = { type: "presence", cursor: { x: 11.25, y: -999999.75 }, editingObjectId };
    expect(decode(JSON.stringify(input))).toEqual(input);
    expect(decode('{"type":"presence"}')).toEqual({ type: "presence" });
  });

  it.each([
    '{"type":"presence","actorId":"spoof"}',
    '{"type":"presence","cursor":{"x":0.01,"y":0}}',
    '{"type":"presence","cursor":{"x":1000000.25,"y":0}}',
    '{"type":"presence","editingObjectId":"not-a-uuid"}',
    '{"type":"presence","cursor":null}',
    '{"type":"presence"',
  ])("rejects invalid or undeclared input %s", (wire) => expect(decode(wire)).toBeNull());

  it("measures the complete wire frame before parsing", () => {
    expect(decode('{"type":"presence"}' + " ".repeat(2029))).toEqual({ type: "presence" });
    expect(decode('{"type":"presence"}' + " ".repeat(2030))).toBeNull();
    expect(decode('{"type":"presence"}', "unknown")).toBeNull();
  });
});
