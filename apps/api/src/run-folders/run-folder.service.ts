import type { RunBug, RunDetail, RunList } from "@sentra/contracts";
import { RunEventTail } from "./run-event-tail";
import type { RunFolderRepository } from "./run-folder.repository";
import { toRunListItem } from "./run-list-item";

export interface OpenEventTailParams {
  runId: string;
  afterSeq: number | null;
}

export class RunFolderService {
  constructor(private readonly repository: RunFolderRepository) {}

  /** Newest first. Runs whose `run.json` is missing or unparseable are skipped (and logged by the repository). */
  async list(): Promise<RunList> {
    const runIds = await this.repository.listRunIds();
    const records = await Promise.all(runIds.map((runId) => this.repository.readRecord({ runId })));
    return records
      .flatMap((record) => (record === null ? [] : [toRunListItem({ record })]))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId));
  }

  /** null when the run folder has no readable `run.json`. */
  async get({ runId }: { runId: string }): Promise<RunDetail | null> {
    const record = await this.repository.readRecord({ runId });
    if (record === null) {
      return null;
    }
    const [metrics, functional, chaos, visual, notes, triage, verifyStates, fixes, resources, plan, preview] = await Promise.all([
      this.repository.readMetrics({ runId }),
      this.repository.readFindings({ runId, agent: "functional" }),
      this.repository.readFindings({ runId, agent: "chaos" }),
      this.repository.readFindings({ runId, agent: "visual" }),
      this.repository.readBugNotes({ runId }),
      this.repository.readTriage({ runId }),
      this.repository.readVerifyStates({ runId }),
      this.repository.readFixes({ runId }),
      this.repository.readResources({ runId }),
      this.repository.readPlan({ runId }),
      this.repository.readPreview({ runId }),
    ]);
    const bugs: RunBug[] = notes.map(({ frontmatter, body }) => ({
      id: frontmatter.id,
      title: body.title,
      severity: frontmatter.severity,
      status: frontmatter.status,
    }));
    const browserContexts = (resources?.contexts ?? []).map(({ openedAt, closedAt }) => ({ openedAt, closedAt }));
    const plannedExecutions = (plan?.executions ?? []).map(({ executionKey, agent, profile, autoCheck }) => ({
      executionKey,
      agent,
      profileId: profile.id,
      autoCheck: autoCheck ?? null,
    }));
    return { record, metrics, findings: { functional, chaos, visual }, bugs, triage, verifyStates, fixes, browserContexts, plannedExecutions, preview };
  }

  async runExists({ runId }: { runId: string }): Promise<boolean> {
    return this.repository.runFolderExists({ runId });
  }

  async openEventTail({ runId, afterSeq }: OpenEventTailParams): Promise<RunEventTail | null> {
    if (!(await this.repository.runFolderExists({ runId }))) {
      return null;
    }
    return new RunEventTail({ repository: this.repository, runId, afterSeq });
  }

  async resolveFile({ runId, relativePath }: { runId: string; relativePath: string }): Promise<string | null> {
    return this.repository.resolveRunFile({ runId, relativePath });
  }
}
