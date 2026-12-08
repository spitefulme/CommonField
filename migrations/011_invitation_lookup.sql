BEGIN;
CREATE TABLE invitation_lookup_clock (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    watermark_ms bigint NOT NULL CHECK (watermark_ms >= 0)
);
INSERT INTO invitation_lookup_clock (singleton, watermark_ms) VALUES (true, 0);

CREATE TABLE invitation_lookup_quota (
    actor_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    team_id uuid NOT NULL REFERENCES teams ON DELETE CASCADE,
    last_trusted_ms bigint NOT NULL CHECK (last_trusted_ms >= 0),
    charged_ms bigint[] NOT NULL CHECK (cardinality(charged_ms) <= 30),
    PRIMARY KEY (actor_id, team_id)
);

CREATE TABLE invitation_lookup_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    actor_id uuid NOT NULL,
    team_id uuid,
    outcome text NOT NULL CHECK (outcome IN ('allowed', 'denied', 'throttled'))
);
COMMIT;
