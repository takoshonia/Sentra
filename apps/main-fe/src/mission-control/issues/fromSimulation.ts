import { issueKindFor, normalizeIssueMessage } from "@sentra/contracts";
import type { IssueGroup } from "@sentra/contracts";
import { simulatedAgents, simulatedFindings } from "../stream/registry";
import type { Agent, Finding } from "../types";
import type { IssueEvidence, IssueStepEvidence, IssueView } from "./types";

/*
  The offline demo has findings but no run folder, so its Issues are built straight from the demo findings:
  one issue each, with the finding's own id so any link that used to open a finding now opens its issue.
*/

interface CustomerTypeParams {
  finding: Finding;
  agents: Agent[];
}

interface FindingParams {
  finding: Finding;
}

interface GroupParams extends FindingParams {
  customerType: "Desktop" | "Mobile";
}

function customerTypeOf({ finding, agents }: CustomerTypeParams): "Desktop" | "Mobile" {
  return agents.find((agent) => agent.id === finding.agentId)?.platform.window === "phone" ? "Mobile" : "Desktop";
}

function simulatedSteps({ finding }: FindingParams): IssueStepEvidence[] {
  if (finding.steps.length === 0) return [];
  const steps: IssueStepEvidence[] = finding.steps.map((label, index) => ({
    label,
    screenshotUrl: null,
    fullPageScreenshotUrl: null,
    clickPoint: null,
    viewport: null,
    // No step recorded a failed expectation in the demo: the last step is the one shown as failing.
    failing: index === finding.steps.length - 1,
    errorText: null,
    box: null,
  }));
  // Same rule as real evidence: the failing step leads the carousel.
  return [...steps].sort((a, b) => Number(b.failing) - Number(a.failing));
}

function simulatedGroup({ finding, customerType }: GroupParams): IssueGroup {
  const actual = finding.actual;
  const kind = issueKindFor({ text: `${finding.title} ${finding.desc} ${actual}` });
  return {
    id: finding.id,
    kind,
    title: finding.title,
    what: finding.desc,
    expected: finding.expected,
    message: normalizeIssueMessage({ text: actual }),
    pages: [finding.location],
    customerTypes: [customerType],
    executionKeys: [finding.agentId],
    observed: actual,
    count: 1,
  };
}

/** Findings adapted to the Issues view, in demo order. */
export function simulatedIssueViews(): IssueView[] {
  const agents = simulatedAgents();
  return simulatedFindings().map((finding) => {
    const customerType = customerTypeOf({ finding, agents });
    const evidence: IssueEvidence = {
      executionKey: finding.agentId,
      page: finding.location,
      customerType,
      agent: finding.agent,
      steps: simulatedSteps({ finding }),
      simulatedAgentId: finding.agentId,
    };
    return { group: simulatedGroup({ finding, customerType }), evidence: [evidence] };
  });
}
