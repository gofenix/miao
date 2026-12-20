import type { HistoryLocation } from "./noteHistory";

/** Neutral structured location for engines — paths only, no instructions. */
export type AgentLocation = {
  note: string;
  files: {
    body: string;
    title?: string;
    source?: string;
  };
  anchor?: HistoryLocation;
  /** Half-open UTF-16 offsets in the original body, before this turn's edits. */
  writeScope?: { file: "target.md"; from: number; to: number };
  tools: {
    history: string;
  };
  historyRoot: string;
};

export function agentLocationJson(location: AgentLocation): string {
  return JSON.stringify(location, null, 2);
}
