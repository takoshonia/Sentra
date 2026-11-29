import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import type { CssVars } from "../screens/cssVars";
import type { RunState } from "../stream/runState";
import { MappingGrid } from "./MappingGrid";
import { PlanPreviewPanel } from "./PlanPreviewPanel";
import { RetiredStrip } from "./RetiredStrip";
import { RunSummary } from "./RunSummary";
import { StageStatusLabel } from "./StageStatusLabel";
import { StartupWidget } from "./StartupWidget";
import { StartRunForm } from "./StartRunForm";
import { computeGridShape } from "./stageLayout";
import type { StageLayout } from "./stageLayout";
import { StageTile } from "./StageTile";
import { useElementSize } from "./useElementSize";

export interface StageProps {
  state: RunState;
  layout: StageLayout;
  onToggleFocus: (agentId: string) => void;
  onOpenAgent: (agentId: string) => void;
  onOpenIssue: (findingId: string) => void;
  onOpenIssues: () => void;
}

/** The virtual computers. Tiles appear as VMs are provisioned, a bug takes the stage, finished agents retire to the strip. */
export function Stage({ state, layout, onToggleFocus, onOpenAgent, onOpenIssue, onOpenIssues }: StageProps) {
  const { ref, size } = useElementSize<HTMLDivElement>();
  const focusId = layout.focus?.agentId ?? null;
  // Between executions the last finished one keeps the stage. The idle text is only for before any execution exists.
  const heldAgentId = layout.active.length === 0 && !state.finished && !state.stalled ? (layout.retired[layout.retired.length - 1] ?? null) : null;
  const stageAgentIds = heldAgentId ? [heldAgentId] : layout.active;
  const stripAgentIds = heldAgentId ? layout.retired.filter((agentId) => agentId !== heldAgentId) : layout.retired;
  const ordered = focusId ? [focusId, ...stageAgentIds.filter((agentId) => agentId !== focusId)] : stageAgentIds;
  const mappingTiles = state.mapping && state.mapping.tiles.length > 0 ? state.mapping.tiles : null;
  // The pause after mapping is only meaningful for a live run that has not finished; the demo has none.
  const preview = !state.meta.simulated && !state.finished ? state.meta.preview : undefined;
  const planPreview = preview !== undefined && preview.state === "waiting" ? preview : null;
  const shape = computeGridShape({ count: ordered.length, hasFocus: focusId !== null, width: size.width, height: size.height });
  const gridStyle: CssVars = {
    "--columns": `repeat(${shape.columns}, minmax(0, 1fr))`,
    "--rows": `repeat(${shape.rows}, minmax(0, 1fr))`,
  };

  return (
    <LayoutGroup>
      <section className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 p-3" aria-label="Virtual computers">
        <div ref={ref} className="relative min-h-0 min-w-0 flex-1">
          {ordered.length === 0 ? (
            state.finished ? (
              <RunSummary state={state} onOpenIssues={onOpenIssues} />
            ) : state.stalled ? (
              <motion.p
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                className="absolute inset-0 flex items-center justify-center font-mono text-sm text-tertiary"
              >
                Run stopped without finishing
              </motion.p>
            ) : (
              <div className="absolute inset-0 flex flex-col gap-3">
                <div className="relative min-h-0 flex-1">
                  {mappingTiles ? (
                    <div className="absolute inset-0 flex flex-col gap-4">
                      <MappingGrid tiles={mappingTiles} />
                      <StageStatusLabel label={state.meta.idleMessage} busy />
                    </div>
                  ) : (
                    <StartupWidget label={state.meta.idleMessage} busy={state.meta.idleBusy !== false} slots={state.meta.boot?.slots} />
                  )}
                </div>
                {/* A form under a live-but-empty stage would invite a duplicate run, so only the idle states get it. */}
                {state.meta.idleBusy === false ? <StartRunForm /> : null}
              </div>
            )
          ) : (
            <div className="grid h-full grid-cols-(--columns) grid-rows-(--rows) gap-3" style={gridStyle}>
              <AnimatePresence mode="popLayout" initial={false}>
              {ordered.map((agentId) => {
                const runtime = state.agents.find((agent) => agent.agentId === agentId);
                if (!runtime) return null;
                return (
                  <StageTile
                    key={agentId}
                    runtime={runtime}
                    time={state.time}
                    focus={layout.focus}
                    findings={state.findings}
                    onToggleFocus={() => onToggleFocus(agentId)}
                    onOpenAgent={() => onOpenAgent(agentId)}
                    onOpenIssue={onOpenIssue}
                  />
                );
              })}
              </AnimatePresence>
            </div>
          )}
          {planPreview === null ? null : <PlanPreviewPanel key={planPreview.createdAt} preview={planPreview} />}
        </div>
        <RetiredStrip agentIds={stripAgentIds} state={state} onOpenAgent={onOpenAgent} />
      </section>
    </LayoutGroup>
  );
}
