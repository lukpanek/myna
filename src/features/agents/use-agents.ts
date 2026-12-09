import { useAgentsDemo } from './demo-store';
import { useLiveAgents } from './live-store';
import type { AgentsSource } from './model';

export type AgentsMode = 'live' | 'demo';

/** The live agents once the server has any (agent service or agent rooms), the demo until then. */
export function useAgents(): AgentsSource & { mode: AgentsMode } {
  const live = useLiveAgents();
  const demo = useAgentsDemo();
  return live.available ? { ...live, mode: 'live' } : { ...demo, mode: 'demo' };
}
