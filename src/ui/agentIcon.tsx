import type { AgentKind } from "../runtime/runtimeSelection";

export function AgentIcon({ agent, size = 20 }: { agent: AgentKind; size?: number }) {
  return <svg class="miao-agent-icon" aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none">
    {agent === "opencode" ? <path fill="currentColor" fill-rule="evenodd" d="M2 2h20v20H2zM6 6v12h12V6zm6 6h6v6h-6z" /> :
      agent === "agy" ? <path d="M2 18 C7 18 7 6 12 6 S17 18 22 18" stroke="currentColor" stroke-width="3" stroke-linecap="round" /> :
      agent === "pi" ? <path fill="currentColor" fill-rule="evenodd"
      d="M2 3h20v18h-8V9h-4v12H2zm2 2v14h4V7h8v12h4V5z" /> :
      agent === "claude" ? <path fill="#D97757"
        d="m11 10-3-8 2-.6 2.3 8L14 1l2 .6-2.6 8.1L19 3l1.4 1.4-6.2 6.3 8-3.4.6 2-8.1 2.2 8.3 1-.4 2.1-8.4-1.9 7 5.2-1.4 1.6-6.4-6 3.3 8.2-2 .7-2.2-8.1-.9 8.7-2.1-.3 1.9-8.6-5 7-1.6-1.4 5.6-6.2-8 3.1-.6-2 8-2.2-8.7-1 .4-2.1 8.6 2L3 6l1.4-1.6z" /> :
        <path stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round"
          d="M6.6 12V6.8A5.4 5.4 0 0 1 16.65 4.05M9.3 7.32v6.24
             M9.3 7.32l4.5-2.6A5.4 5.4 0 0 1 21.21 12.05M14.7 7.32l-5.4 3.12
             M14.7 7.32l4.5 2.6A5.4 5.4 0 0 1 16.56 20M17.4 12 12 8.88
             M17.4 12v5.2A5.4 5.4 0 0 1 7.35 19.95M14.7 16.68v-6.24
             M14.7 16.68l-4.5 2.6A5.4 5.4 0 0 1 2.79 11.95M9.3 16.68l5.4-3.12
             M9.3 16.68l-4.5-2.6A5.4 5.4 0 0 1 7.44 4M6.6 12l5.4 3.12" />}
  </svg>;
}
