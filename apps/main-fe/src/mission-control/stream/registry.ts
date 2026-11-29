import { AGENTS, FINDINGS } from "../sim";
import type { Agent, Finding } from "../types";

/*
  The views look agents and findings up by id in the arrays exported from sim.ts (findAgent, findFinding, AGENTS,
  FINDINGS). Rather than rewrite every view, the run source swaps the contents of those arrays in place: the
  simulation's own data, or the live run's. Callers install before rendering the state that refers to them.
  Follow-up: replace with a context provider once the views take their data from props.
*/

const SIMULATED_AGENTS: Agent[] = [...AGENTS];
const SIMULATED_FINDINGS: Finding[] = [...FINDINGS];

/** The built-in demo data, untouched by a live run's registry swap. */
export function simulatedAgents(): Agent[] {
  return [...SIMULATED_AGENTS];
}

export function simulatedFindings(): Finding[] {
  return [...SIMULATED_FINDINGS];
}

export interface RegistryContents {
  agents: Agent[];
  findings: Finding[];
}

export function installRegistry({ agents, findings }: RegistryContents): void {
  AGENTS.splice(0, AGENTS.length, ...agents);
  FINDINGS.splice(0, FINDINGS.length, ...findings);
}

export function installSimulatedRegistry(): void {
  installRegistry({ agents: SIMULATED_AGENTS, findings: SIMULATED_FINDINGS });
}
