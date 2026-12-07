/**
 * Logging port for the memory workers. The agents sit in an inner layer and must not import
 * infrastructure, so they log through this sink; the composition root (src/index.ts) plugs in
 * the real debug log with setAgentLog. Until then events are dropped.
 */
export type AgentLog = (event: string, data?: Record<string, unknown>) => void;

const noop: AgentLog = () => {};
let sink: AgentLog = noop;

/** Install the sink agent events go to. Pass nothing to restore the no-op default. */
export function setAgentLog(log?: AgentLog): void {
	sink = log ?? noop;
}

export function agentLog(event: string, data: Record<string, unknown> = {}): void {
	sink(event, data);
}
