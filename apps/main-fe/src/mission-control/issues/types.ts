import type { CustomerType, IssueGroup } from "@sentra/contracts";
import type { AgentKey } from "../types";

/** One captured viewport, in CSS pixels. */
export interface IssueViewport {
  width: number;
  height: number;
}

export interface IssuePoint {
  x: number;
  y: number;
}

/** Element the layout check measured, relative to the captured viewport. */
export interface IssueBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One step of one execution, ready for the evidence carousel. */
export interface IssueStepEvidence {
  label: string;
  screenshotUrl: string | null;
  /** Whole-page capture, on the final auto-check step when the runner recorded one. */
  fullPageScreenshotUrl: string | null;
  clickPoint: IssuePoint | null;
  viewport: IssueViewport | null;
  /** True for the step whose expectation failed, or the last step when none did. */
  failing: boolean;
  errorText: string | null;
  /** No run data carries a box today; the modal outlines one when a producer starts recording it. */
  box: IssueBox | null;
}

/** One execution (one page in the run) that showed the issue. */
export interface IssueEvidence {
  executionKey: string;
  /** Page URL, or a path when no URL was recorded. */
  page: string;
  customerType: CustomerType;
  /** Agent that ran the execution; colours the pointer in the evidence shot. */
  agent?: AgentKey;
  /** Failing step first, then the rest in execution order. */
  steps: IssueStepEvidence[];
  /** Simulated runs have no screenshots; the modal renders the demo screen for this agent instead. */
  simulatedAgentId?: string;
}

/** An issue group with the evidence the modal shows. */
export interface IssueView {
  group: IssueGroup;
  evidence: IssueEvidence[];
}
