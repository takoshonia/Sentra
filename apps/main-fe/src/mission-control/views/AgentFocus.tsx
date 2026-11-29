import type { CSSProperties } from "react";
import { AgentChip } from "../../components/ui/AgentChip";
import { Badge } from "../../components/ui/Badge";
import { FindingRow } from "../../components/ui/FindingRow";
import { Icon } from "../../components/ui/Icon";
import { Panel } from "../../components/ui/Panel";
import { ProgressBar } from "../../components/ui/ProgressBar";
import { AgentScreen } from "../screens/AgentScreen";
import { SimScreen } from "../screens/SimScreen";
import type { AgentStatus } from "../types";
import { AGENTS, FINDINGS, agentState, clock, findAgent, stageOf } from "../sim";

export interface AgentFocusProps {
  t: number;
  agentId: string;
  onCollapse: () => void;
  onSwitch: (agentId: string) => void;
  onIssue: (findingId: string) => void;
}

type CssVars = CSSProperties & Record<`--${string}`, string>;

const STATUS_LABEL: Record<AgentStatus, string> = {
  running: "Running",
  found: "Finding",
  done: "Complete",
  queued: "Queued",
};

function statusTone(status: AgentStatus) {
  if (status === "done") return "success";
  if (status === "found") return "danger";
  if (status === "queued") return "neutral";
  return "live";
}

export function AgentFocus({ t, agentId, onCollapse, onSwitch, onIssue }: AgentFocusProps) {
  const agent = findAgent(agentId);
  const state = agentState(agent, t);
  const agentColor: CssVars = { "--agent": `var(--agent-${agent.key})` };
  const thoughtCount = Math.max(
    0,
    Math.min(agent.thoughts.length, Math.floor((state.local / agent.dur) * agent.thoughts.length * 1.4) + 1),
  );
  const thoughts = agent.thoughts.slice(0, thoughtCount);
  const mine = FINDINGS.filter((finding) => finding.agentId === agent.id && t >= (finding.stages[0] ?? Infinity));

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_340px] gap-3 p-4">
      <div className="flex min-h-0 flex-col gap-2.5">
        <div className="flex flex-wrap gap-1.5">
          {AGENTS.map((other) => {
            const otherStatus = agentState(other, t).status;
            const selected = other.id === agent.id;
            return (
              <button
                key={other.id}
                type="button"
                onClick={() => onSwitch(other.id)}
                className={`cursor-pointer rounded-xs border-0 bg-transparent p-0 focus-visible:shadow-focus ${
                  selected ? "opacity-100 shadow-[0_0_0_1px_var(--signal-500)]" : "opacity-60"
                }`}
              >
                <AgentChip
                  agent={other.key}
                  id={other.id}
                  showName={false}
                  size="sm"
                  className={otherStatus === "found" ? "bg-danger-soft" : undefined}
                />
              </button>
            );
          })}
        </div>
        <AgentScreen
          agent={agent.key}
          id={agent.id}
          name={`${agent.name} agent`}
          url={agent.url}
          platform={agent.platform}
          status={state.status}
          expanded
          elapsed={state.status === "queued" ? undefined : clock(Math.max(0, state.local))}
          progress={state.progress}
          action={state.status === "queued" ? "waiting" : agent.actions[state.idx]}
          findings={mine.length}
          onExpand={onCollapse}
          className="flex-1"
        >
          <SimScreen agent={agent} time={t} />
        </AgentScreen>
      </div>

      <div className="flex min-h-0 flex-col gap-2.5 overflow-auto">
        <Panel>
          <div className="flex flex-col gap-2.5">
            <div className="flex items-center gap-2">
              <AgentChip agent={agent.key} id={agent.id} />
              <span className="flex-1" />
              <Badge tone={statusTone(state.status)} dot>
                {STATUS_LABEL[state.status]}
              </Badge>
            </div>
            <div className="text-base text-secondary">{agent.resp}</div>
            <ProgressBar value={state.progress} tone={state.status === "done" ? "success" : "live"} />
            <div className="flex justify-between font-mono text-xs leading-none text-tertiary">
              <span>{agent.url}</span>
              <span>{state.progress}%</span>
            </div>
            <div className="flex items-center gap-2 font-mono text-xs leading-none text-secondary">
              <Icon name={`brand-${agent.platform.icon}`} size={12} color="var(--gray-11)" />
              {agent.platform.version} · {agent.platform.device ? `${agent.platform.device} · ` : ""}
              {agent.platform.app}
              {agent.platform.viewport ? ` · ${agent.platform.viewport}` : ""}
            </div>
          </div>
        </Panel>

        <Panel title="Reasoning summary" icon={<Icon name="sparkle" size={12} color="var(--gray-8)" />}>
          <div className="flex flex-col gap-2.5">
            {state.status === "queued" ? (
              <span className="text-sm text-tertiary">
                Starts when there is something to {agent.key === "verify" ? "verify" : "reproduce"}.
              </span>
            ) : (
              thoughts.map((thought, index) => (
                <div
                  key={index}
                  className={`grid animate-fade-up grid-cols-[16px_1fr] gap-1.5 text-[12.5px] leading-normal ${
                    index === thoughts.length - 1 ? "text-primary" : "text-secondary"
                  }`}
                >
                  <span className="font-mono text-[10.5px] leading-[19px] font-medium text-(--agent)" style={agentColor}>
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  {thought}
                </div>
              ))
            )}
          </div>
        </Panel>

        <Panel title="Actions" count={`${Math.max(0, state.idx + 1)}/${agent.actions.length}`} padded={false} bodyClassName="py-1">
          {agent.actions.map((action, index) => {
            const done = index < state.idx || state.status === "done";
            const current = index === state.idx && state.status !== "done";
            return (
              <div
                key={index}
                className={`grid grid-cols-[16px_1fr] items-center gap-2 px-3 py-[5px] ${current ? "bg-hover" : "bg-transparent"}`}
              >
                {done ? (
                  <Icon name="check" size={12} color="var(--green-500)" />
                ) : current ? (
                  <span
                    className="m-[3px] size-1.5 animate-pulse-dot rounded-full bg-(--agent) text-(--agent)"
                    style={agentColor}
                  />
                ) : (
                  <span className="m-[3px] size-1.5 rounded-full bg-default" />
                )}
                <span
                  className={`font-mono text-[11.5px] leading-[1.4] ${done || current ? "text-primary" : "text-tertiary"}`}
                >
                  {action}
                </span>
              </div>
            );
          })}
        </Panel>

        {mine.length ? (
          <Panel title="Issues from this agent" count={mine.length} padded={false}>
            {mine.map((finding) => (
              <FindingRow
                key={finding.id}
                id={finding.id}
                title={finding.title}
                severity={finding.sev}
                agent={finding.agent}
                agentId={finding.agentId}
                stage={stageOf(finding, t)}
                onClick={() => onIssue(finding.id)}
              />
            ))}
          </Panel>
        ) : null}
      </div>
    </div>
  );
}
