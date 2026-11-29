import { AnimatePresence, motion } from "motion/react";
import type { ReactNode, Ref } from "react";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Icon } from "../../components/ui/Icon";
import { Spinner } from "../../components/ui/Spinner";
import { LifecycleTrack } from "../../components/ui/LifecycleTrack";
import { SeverityBadge } from "../../components/ui/SeverityBadge";
import { AgentScreen } from "../screens/AgentScreen";
import type { AgentScreenStatus } from "../screens/AgentScreen";
import type { CssVars } from "../screens/cssVars";
import { ShotFrame } from "../screens/ShotFrame";
import { SimScreen } from "../screens/SimScreen";
import { agentState, clock, findAgent, findFinding } from "../sim";
import type { Frame } from "../stream/events";
import type { AgentRuntime, FindingRuntime } from "../stream/runState";
import type { StageFocus } from "./stageLayout";

export interface StageTileProps {
  /** Forwarded to the root element: AnimatePresence popLayout measures it when the tile leaves. */
  ref?: Ref<HTMLDivElement>;
  runtime: AgentRuntime;
  time: number;
  focus: StageFocus | null;
  findings: FindingRuntime[];
  onToggleFocus: () => void;
  onOpenAgent: () => void;
  onOpenIssue: (findingId: string) => void;
}

const TILE_SPRING = { type: "spring", stiffness: 260, damping: 32, mass: 0.9 } as const;

function tileStatus(runtime: AgentRuntime, time: number): AgentScreenStatus {
  if (runtime.phase === "provisioning") return "queued";
  if (runtime.phase === "done") return "done";
  return agentState(findAgent(runtime.agentId), time).status;
}

interface ViewLabelParams {
  frame: Frame;
  isPhone: boolean;
  platformViewport: string | undefined;
}

/** "Mobile · 390 × 844" / "Desktop · 1440 × 900", from the frame the tile is actually showing. */
function viewLabelFor({ frame, isPhone, platformViewport }: ViewLabelParams): string {
  const viewport = frame.kind === "screenshot" ? `${frame.width} × ${frame.height}` : platformViewport;
  const device = isPhone ? "Mobile" : "Desktop";
  return viewport === undefined ? device : `${device} · ${viewport}`;
}

interface TileHeaderStatusProps {
  runtime: AgentRuntime;
  findingCount: number;
  healed: number;
}

/** PASS/FAIL/Healed (or queued) inside the tile header, so nothing floats over the bug count. */
function TileHeaderStatus({ runtime, findingCount, healed }: TileHeaderStatusProps): ReactNode {
  if (runtime.phase === "provisioning") {
    return (
      <span className="inline-flex items-center gap-1.5 font-mono text-2xs text-tertiary">
        <Spinner sizeClass="size-3" />
        queued
      </span>
    );
  }
  if (runtime.phase !== "done") return null;
  return (
    <>
      {findingCount === 0 && healed > 0 ? (
        <Badge tone="warning" icon="sparkle" mono>
          Healed
        </Badge>
      ) : null}
      <Badge tone={findingCount > 0 ? "danger" : "success"} icon={findingCount > 0 ? "x" : "check"} mono>
        {findingCount > 0 ? "FAIL" : "PASS"}
      </Badge>
    </>
  );
}

/** One virtual computer on the stage. Spans 2×2 cells while it holds the focus. */
export function StageTile({ ref, runtime, time, focus, findings, onToggleFocus, onOpenAgent, onOpenIssue }: StageTileProps) {
  const agent = findAgent(runtime.agentId);
  const state = agentState(agent, time);
  const focused = focus?.agentId === runtime.agentId;
  const findingCount = findings.filter((finding) => findFinding(finding.findingId).agentId === agent.id).length;
  const status = tileStatus(runtime, time);
  const healed = runtime.healed ?? 0;
  const frame = runtime.frame;
  const isPhone = agent.platform.window === "phone";
  // A captured viewport keeps its own shape in the window; the simulation keeps the desk's fixed one.
  const aspect = frame.kind === "screenshot" ? `${frame.width} / ${frame.height}` : "16 / 10";
  const viewLabel = viewLabelFor({ frame, isPhone, platformViewport: agent.platform.viewport });

  return (
    <motion.div
      ref={ref}
      layout
      layoutId={`stage-${agent.id}`}
      initial={{ opacity: 0, scale: 0.92 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.92, transition: { duration: 0.18 } }}
      transition={TILE_SPRING}
      className={`relative min-h-0 min-w-0 ${focused ? "z-10 col-span-2 row-span-2" : "z-0"}`}
    >
      <AgentScreen
        fill
        expanded={focused}
        selected={focus?.kind === "pinned" && focused}
        agent={agent.key}
        id={agent.id}
        name={focused ? `${agent.name} agent` : undefined}
        url={agent.url}
        platform={agent.platform}
        status={status}
        elapsed={status === "queued" ? null : clock(Math.max(0, state.local))}
        progress={state.progress}
        findings={findingCount}
        action={runtime.action ?? (runtime.phase === "provisioning" ? "provisioning virtual computer…" : "starting")}
        aspect={aspect}
        viewLabel={viewLabel}
        headerRight={<TileHeaderStatus runtime={runtime} findingCount={findingCount} healed={healed} />}
        onExpand={onOpenAgent}
        onSelect={onToggleFocus}
      >
        {frame.kind === "screenshot" ? (
          <ShotFrame
            url={frame.url}
            viewport={{ width: frame.width, height: frame.height }}
            fullPageUrl={frame.fullPageUrl ?? null}
            allowFullPage={focused}
            clickPoint={frame.clickPoint ?? null}
            stepLabel={frame.stepLabel ?? null}
            clicking={frame.clicking ?? false}
            agent={agent.key}
            stepKey={runtime.stepIndex}
          />
        ) : (
          <SimScreen agent={agent} time={time} />
        )}
      </AgentScreen>
      <AnimatePresence>
        {focused && focus.kind === "finding" ? (
          <FindingCallout
            key={focus.findingId}
            findingId={focus.findingId}
            stage={findings.find((finding) => finding.findingId === focus.findingId)?.stage ?? 0}
            remaining={Math.max(0, focus.until - time)}
            onOpen={() => onOpenIssue(focus.findingId)}
          />
        ) : null}
        {focused && focus.kind === "pinned" ? (
          <motion.span
            key="pinned"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            className="pointer-events-none absolute top-[52px] right-3 inline-flex items-center gap-1.5 rounded-sm bg-overlay px-2 py-1 font-mono text-2xs text-secondary shadow-md"
          >
            pinned · click or Esc to release
          </motion.span>
        ) : null}
      </AnimatePresence>
    </motion.div>
  );
}
interface FindingCalloutProps {
  findingId: string;
  stage: number;
  /** Seconds until the next queued bug takes the stage. */
  remaining: number;
  onOpen: () => void;
}

function FindingCallout({ findingId, stage, remaining, onOpen }: FindingCalloutProps) {
  const finding = findFinding(findingId);
  const countdownStyle: CssVars = { "--remaining": `${Math.min(1, remaining / 6) * 100}%` };
  return (
    <motion.aside
      initial={{ opacity: 0, y: 16, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 8 }}
      transition={{ type: "spring", stiffness: 320, damping: 30, delay: 0.25 }}
      onClick={(event) => event.stopPropagation()}
      className="absolute bottom-[46px] left-4 w-[min(380px,calc(100%-32px))] overflow-hidden rounded-lg bg-overlay shadow-lg"
    >
      <div className="flex flex-col gap-2.5 p-3.5">
        <div className="flex items-center gap-2">
          <SeverityBadge level={finding.sev} untriaged={finding.untriaged} />
          <span className="font-mono text-xs text-tertiary">{finding.id}</span>
          <span className="flex-1" />
          <span className="inline-flex items-center gap-1 font-mono text-2xs text-tertiary">
            <Icon name="mouse-pointer-2" size={10} />
            {finding.location}
          </span>
        </div>
        <p className="text-md leading-snug font-semibold text-primary">{finding.title}</p>
        <p className="line-clamp-2 text-sm leading-normal text-secondary">{finding.actual}</p>
        <LifecycleTrack stage={stage} compact />
        <div className="flex items-center gap-2 pt-0.5">
          <Button size="sm" variant="secondary" iconRight="chevron-right" onClick={onOpen}>
            Open issue
          </Button>
          <span className="flex-1" />
          <span className="font-mono text-2xs text-tertiary">back to grid in {Math.ceil(remaining)}s</span>
        </div>
      </div>
      <span className="block h-[2px] w-(--remaining) bg-danger transition-[width] duration-300 ease-linear" style={countdownStyle} />
    </motion.aside>
  );
}
