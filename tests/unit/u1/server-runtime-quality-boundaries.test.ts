import { describe, expect, it, vi } from "vitest";
import { normalizeBootstrapTeamName, validateBootstrapOperatorRecord } from "../../../src/server/runtime-config.js";
import { checkTeamsOrigin, type TeamsBoardOrigin } from "../../../src/server/teams-position-authority.js";
import { readAuthorizedBoardEvents } from "../../../src/server/teams-board-state.js";

// Characterization: these pass on the original source. Sonar is the static RED.
const salt = Buffer.alloc(16, 1).toString("base64").replaceAll("=", "");
const output = Buffer.alloc(32, 2).toString("base64").replaceAll("=", "");
const record = {
  normalizedEmail: "operator@example.test", displayName: "Synthetic operator",
  passwordHash: `$argon2id$v=19$m=65536,t=3,p=1$${salt}$${output}`,
};
const origin: TeamsBoardOrigin = {
  actorId: "actor", teamId: "team", boardId: "board", sessionDigest: Buffer.alloc(32),
  writerGeneration: "1", writerNonce: "nonce", isOriginCurrent: () => true,
};

describe("server runtime quality boundary characterization", () => {
  it.each([" ", "\t", "\n", "\r", "\u0085", "\u00a0", "\u1680", "\u2000", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000"])(
    "trims Unicode White_Space %j without changing the composed team name", (space) => {
      expect(normalizeBootstrapTeamName(`${space}Cafe\u0301${space}`)).toBe("Café");
      expect(normalizeBootstrapTeamName(space.repeat(100))).toBeNull();
    },
  );
  it("preserves FEFF and zero-width space, unlike JavaScript trim", () => {
    expect(normalizeBootstrapTeamName("\ufeffTeam\ufeff")).toBe("\ufeffTeam\ufeff");
    expect(normalizeBootstrapTeamName("\u200bTeam\u200b")).toBe("\u200bTeam\u200b");
    expect(normalizeBootstrapTeamName("Team\u0085Name")).toBeNull();
    expect(normalizeBootstrapTeamName("Team\r\nName")).toBeNull();
    expect(normalizeBootstrapTeamName("😀".repeat(100))).toBe("😀".repeat(100));
    expect(normalizeBootstrapTeamName("😀".repeat(101))).toBeNull();
  });
  it("retains canonical unpadded Argon2 encodings and returns a frozen detached record", () => {
    const actual = validateBootstrapOperatorRecord(record);
    expect(actual).toEqual(record);
    expect(actual).not.toBe(record);
    expect(Object.isFrozen(actual)).toBe(true);
  });
  it.each([
    `${salt}=`, `${salt.slice(0, -1)}F`, salt.slice(0, -1), `${salt} `,
  ])("rejects noncanonical or wrong-sized salt %j with the same opaque failure", (value) => {
    expect(() => validateBootstrapOperatorRecord({ ...record,
      passwordHash: `$argon2id$v=19$m=65536,t=3,p=1$${value}$${output}`,
    })).toThrow("configuration_invalid:bootstrap_operator_record");
  });
  it.each([`${output}=`, output.slice(0, -1), `${output.slice(0, -1)}J`])(
    "rejects noncanonical or wrong-sized output %j", (value) => {
      expect(() => validateBootstrapOperatorRecord({ ...record,
        passwordHash: `$argon2id$v=19$m=65536,t=3,p=1$${salt}$${value}`,
      })).toThrow("configuration_invalid:bootstrap_operator_record");
    },
  );
  it.each(["0", "01", "-1", "1.0", "١", "１", "1\n", ""])(
    "rejects generation %j before touching the database", async (writerGeneration) => {
      const query = vi.fn();
      expect(await checkTeamsOrigin({ query } as never, { ...origin, writerGeneration }))
        .toEqual({ denied: "request_protection_failed" });
      expect(query).not.toHaveBeenCalled();
    },
  );
  it.each(["01", "-1", "1.0", "١", "１", "10000000000000000000", ""])(
    "rejects cursor %j before beginning a read transaction", async (cursor) => {
      const query = vi.fn();
      expect(await readAuthorizedBoardEvents({ query } as never, origin, cursor)).toBeNull();
      expect(query).not.toHaveBeenCalled();
    },
  );
});
