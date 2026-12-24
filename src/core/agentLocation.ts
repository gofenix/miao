import type { HistoryLocation } from "./noteHistory";

/** Neutral structured location for engines — paths only, no instructions. */
export type AgentLocation = {
  note: string;
  files: {
    body: string;
    title?: string;
    source?: string;
    draft?: string;
    draftTitle?: string;
  };
  anchor?: HistoryLocation;
  tools: {
    history: string;
  };
  historyRoot: string;
};

export function agentLocationJson(location: AgentLocation): string {
  return JSON.stringify(location, null, 2);
}
