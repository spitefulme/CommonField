import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { expect, expectTypeOf, it } from "vitest";
import type { RoutedConnector as GeometryRoute } from "../../../src/board-content/connector-geometry.js";
import type { RoutedConnector as CrossingRoute } from "../../../src/board-content/connector-crossings.js";
import type { CopyMember } from "../../../src/collaboration/canvas-group-copies.js";
import { domainGeometryProbes } from "./domain-refactor-probes.js";
import { revision, connectorOrderKey } from "../../../src/collaboration/teams-protocol.js";
import { planConnectorAppearance } from "../../../src/board-content/connector-appearance.js";
import { expireInvitations } from "../../../src/access-control/delivery-recovery.js";

it("preserves absent versus explicitly undefined optional route properties", () => {
  type SceneRank = Partial<{ sceneRank: string | undefined }>;
  expectTypeOf<Pick<CrossingRoute, "sceneRank">>().toEqualTypeOf<Readonly<SceneRank>>();
  expectTypeOf<Pick<Extract<CopyMember, { kind: "connector" }>, "sceneRank">>().toEqualTypeOf<SceneRank>();
  expectTypeOf<Pick<GeometryRoute, "width">>().toEqualTypeOf<Partial<{ width: number | undefined }>>();
  expect({ sceneRank: undefined }).toHaveProperty("sceneRank");
});

it("retains the qualified geometry matrix including degeneracy, route priority and code-unit ordering", () => {
  const results = domainGeometryProbes();
  expect(results).toHaveLength(5230);
  expect(createHash("sha256").update(JSON.stringify(results)).digest("hex"))
    .toBe("f4327cd97312e07e7cfa30d3cbdfaded4405acaa5654e7770c3a3c6e7a5268f8");
});

it("retains ASCII canonical decimal acceptance including newline boundaries", () => {
  for (const schema of [revision, connectorOrderKey]) {
    for (const value of ["0", "1", "999999999999999999999999999999"]) expect(schema.safeParse(value).success).toBe(true);
    for (const value of ["", "00", "01", "-1", "1.0", "١", "１", "1\n", "1\r\n", "1\u2028", "1\u2029"])
      expect(schema.safeParse(value).success).toBe(false);
  }
});

it("preserves appearance head getter evaluation and omitted head rejection", () => {
  const current = { width: 3, style: "solid", startTip: "none", endTip: "none", lineJumps: true } as const;
  const reads: string[] = [];
  const head = { get head() { reads.push("head"); return "prior"; },
    get revision() { reads.push("revision"); return 3n; } };
  expect(planConnectorAppearance(current, { width: 6 }, { width: head })?.fields[0]?.expected)
    .toEqual({ head: "prior", revision: 3n });
  expect(reads).toEqual(["head", "revision", "revision", "head", "revision"]);
  expect(planConnectorAppearance(current, { width: 6 }, { width: undefined } as unknown as Record<string, typeof head>)).toBeNull();
});

it("retains invitation expiration scope precedence, SQL and parameter identity", async () => {
  const calls: { sql: string; values: unknown[] }[] = [];
  const client = { query: async (sql: string, values: unknown[]) => { calls.push({ sql, values }); } } as unknown as PoolClient;
  const digest = Buffer.from("digest");
  for (const scope of [null, { teamId: "team" }, { invitationId: "invitation" }, { tokenDigest: digest }])
    await expireInvitations(client, scope);
  expect(calls.map(({ values }) => values)).toEqual([[], ["team"], ["invitation"], [digest]]);
  expect(calls.map(({ sql }) => /clock_timestamp\(\) (.*)\n/.exec(sql)?.[1]))
    .toEqual(["", "AND team_id=$1", "AND id=$1", "AND token_digest=$1"]);
  expect(new Set(calls.map(({ sql }) => sql.replace(/clock_timestamp\(\) .*\n/, "clock_timestamp() SCOPE\n"))).size).toBe(1);
  expect(calls[3]?.values[0]).toBe(digest);
});
