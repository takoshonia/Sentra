/*
  Run events as the dashboard consumes them. Today they come from the simulated
  stream; later the same events arrive over a WebSocket from the agent runtime.
  PROPOSAL ONLY: run events and evidence shapes are Open in
  .ai/architecture/README.md. Move to @sentra/contracts once the team agrees.
*/

/** A step's click point, in CSS pixels of the captured viewport. */
export interface FrameClickPoint {
  x: number;
  y: number;
}

/** What a virtual computer shows. A live run sends a Playwright screenshot per step. */
export type Frame =
  | { kind: "simulated" }
  | {
      kind: "screenshot";
      url: string;
      width: number;
      height: number;
      /** Where the step clicked, so the tile can draw the agent's pointer on the shot. */
      clickPoint?: FrameClickPoint | null;
      /** True for click, double-click and repeat-click steps: the pointer shows a click ring. */
      clicking?: boolean;
      /** The step's instruction, shown as a short label on the shot. */
      stepLabel?: string;
      /** Full-page capture of the same step, when the runner recorded one. */
      fullPageUrl?: string | null;
    };

export type RunEvent =
  | { type: "agent_provisioning"; at: number; agentId: string }
  | { type: "agent_started"; at: number; agentId: string }
  | { type: "agent_step"; at: number; agentId: string; stepIndex: number; action: string; frame: Frame }
  | { type: "agent_finished"; at: number; agentId: string }
  /** stage: 0 discovered, 1 reproduced, 2 fix proposed, 3 retested, 4 verified. */
  | { type: "finding_stage"; at: number; findingId: string; stage: number }
  | { type: "run_finished"; at: number };

/** Sent by the stream itself, not by the run: clock ticks and a reset before a replay. */
export type StreamSignal = { type: "clock"; at: number } | { type: "reset" };

export type StreamMessage = RunEvent | StreamSignal;

export type StreamListener = (message: StreamMessage) => void;

/** Transport-agnostic source of run events. A WebSocket client implements the same interface. */
export interface RunStream {
  subscribe(listener: StreamListener): () => void;
}
