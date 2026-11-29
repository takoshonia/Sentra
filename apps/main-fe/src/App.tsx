import { MotionConfig } from "motion/react";
import { useEffect, useMemo, useState } from "react";
import { issueIdForFinding } from "./mission-control/issues/format";
import { simulatedIssueViews } from "./mission-control/issues/fromSimulation";
import { IssuesView } from "./mission-control/issues/IssuesView";
import type { IssueView } from "./mission-control/issues/types";
import { AGENTS, FINDINGS, findAgent } from "./mission-control/sim";
import { Stage } from "./mission-control/stage/Stage";
import { computeStageLayout } from "./mission-control/stage/stageLayout";
import { useDashboardRun } from "./mission-control/stream/useDashboardRun";
import { AgentFocus } from "./mission-control/views/AgentFocus";
import { RunBar } from "./mission-control/views/RunBar";
import type { Theme } from "./mission-control/views/RunBar";

const THEME_KEY = "mc-theme";

type View = { kind: "stage" } | { kind: "agent"; agentId: string } | { kind: "issues"; issueId: string | null };

function readSavedTheme(): Theme | null {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === "light" || saved === "dark" ? saved : null;
  } catch {
    return null;
  }
}

function initialTheme(): Theme {
  const attribute = document.documentElement.getAttribute("data-theme");
  if (attribute === "light" || attribute === "dark") return attribute;
  return readSavedTheme() ?? (window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
}

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
}

export function App() {
  const { state, playing, togglePlaying, restart, sourceKey } = useDashboardRun();
  const [selectedView, setView] = useState<View>({ kind: "stage" });
  // Real runs group their FAIL observations in liveRun; the offline demo adapts its built-in findings.
  const issues = useMemo<IssueView[]>(
    () => (state.meta.simulated ? simulatedIssueViews() : (state.issues ?? [])),
    [state.meta.simulated, state.issues],
  );
  // An agent or issue of a run that is no longer shown falls back instead of rendering stale data.
  const view: View =
    selectedView.kind === "agent" && !AGENTS.some((agent) => agent.id === selectedView.agentId)
      ? { kind: "stage" }
      : selectedView.kind === "issues" && selectedView.issueId !== null && !issues.some((candidate) => candidate.group.id === selectedView.issueId)
        ? { kind: "issues", issueId: null }
        : selectedView;
  const [pinnedAgentId, setPinnedAgentId] = useState<string | null>(null);
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const layout = computeStageLayout({ state, pinnedAgentId });

  useEffect(() => {
    setView({ kind: "stage" });
    setPinnedAgentId(null);
  }, [sourceKey]);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isTyping(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape") {
        if (view.kind === "issues" && view.issueId !== null) setView({ kind: "issues", issueId: null });
        else if (view.kind !== "stage") setView({ kind: "stage" });
        else setPinnedAgentId(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [view]);

  const toggleTheme = () =>
    setTheme((current) => {
      const next: Theme = current === "light" ? "dark" : "light";
      try {
        localStorage.setItem(THEME_KEY, next);
      } catch {
        // Storage unavailable: the choice just won't persist.
      }
      return next;
    });

  const openIssue = (issueId: string | null) => setView({ kind: "issues", issueId });
  /** A stage callout or agent row passes a finding id: open the issue grouped from that execution. */
  const openIssueForFinding = (findingId: string) => {
    const executionKey = FINDINGS.find((finding) => finding.id === findingId)?.agentId ?? findingId;
    openIssue(issueIdForFinding({ issues, findingId, executionKey }));
  };
  const openAgent = (agentId: string) => setView({ kind: "agent", agentId });
  const toggleFocus = (agentId: string) => setPinnedAgentId((current) => (current === agentId ? null : agentId));
  const replay = () => {
    setPinnedAgentId(null);
    setView({ kind: "stage" });
    restart();
  };

  const openIssueView = view.kind === "issues" && view.issueId !== null ? issues.find((candidate) => candidate.group.id === view.issueId) : undefined;
  const detail =
    view.kind === "agent"
      ? `${view.agentId} · ${findAgent(view.agentId).name}`
      : view.kind === "issues"
        ? (openIssueView?.group.title ?? "Issues")
        : null;

  return (
    <MotionConfig reducedMotion="user">
      <div className="flex h-full min-w-0 flex-col">
        <RunBar
          state={state}
          playing={playing}
          detail={detail}
          issuesOpen={view.kind === "issues"}
          issueCount={issues.length}
          theme={theme}
          onHome={() => setView({ kind: "stage" })}
          onOpenIssues={() => openIssue(null)}
          onTogglePlaying={togglePlaying}
          onRestart={replay}
          onTheme={toggleTheme}
        />
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {view.kind === "stage" ? (
            <Stage
              state={state}
              layout={layout}
              onToggleFocus={toggleFocus}
              onOpenAgent={openAgent}
              onOpenIssue={openIssueForFinding}
              onOpenIssues={() => openIssue(null)}
            />
          ) : null}
          {view.kind === "agent" ? (
            <AgentFocus
              t={state.time}
              agentId={view.agentId}
              onCollapse={() => setView({ kind: "stage" })}
              onSwitch={openAgent}
              onIssue={openIssueForFinding}
            />
          ) : null}
          {view.kind === "issues" ? (
            <IssuesView issues={issues} openIssueId={view.issueId} time={state.time} onOpenIssue={openIssue} />
          ) : null}
        </main>
      </div>
    </MotionConfig>
  );
}
