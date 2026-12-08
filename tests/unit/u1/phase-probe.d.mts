type Scenario = "retry" | "reconnect" | "discard" | "discard-conflict";
type PhaseEvent = { label: string; elapsedMs: number; afterCleanup: boolean };
export function createProbe(now?: () => number): {
  begin(scenario: Scenario): { mark(label: string): void };
  hasCurrent(): boolean;
  cleanupBegin(): void;
  cleanupEnd(): void;
  snapshot(): { kind: string; clock: string; originalTimeoutMs: number; frames: Array<{scenario: Scenario; overflow: boolean; events: PhaseEvent[]}> };
  flush(prefix: string | undefined, phase: "cleanup-enter" | "cleanup-exit" | "all-exit"): void;
};
