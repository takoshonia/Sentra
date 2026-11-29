import { animate, motion, useMotionValue, useTransform } from "motion/react";
import { useEffect } from "react";
import type { ReactNode } from "react";
import { Icon } from "../../components/ui/Icon";
import { IconButton } from "../../components/ui/IconButton";
import { StatusDot } from "../../components/ui/StatusDot";
import { Badge } from "../../components/ui/Badge";
import { clock } from "../sim";
import type { RunState } from "../stream/runState";

export type Theme = "light" | "dark";

export interface RunBarProps {
  state: RunState;
  playing: boolean;
  /** Extra crumbs after the run title (agent or Issues detail). */
  detail: string | null;
  issuesOpen: boolean;
  /** Groups in the Issues view, shown on the button. */
  issueCount: number;
  theme: Theme;
  onHome: () => void;
  onOpenIssues: () => void;
  onTogglePlaying: () => void;
  onRestart: () => void;
  onTheme: () => void;
}

interface TickerProps {
  value: number;
  format: (value: number) => string;
}

/** Number that eases to its new value instead of jumping. */
function Ticker({ value, format }: TickerProps) {
  const motionValue = useMotionValue(value);
  const text = useTransform(motionValue, format);
  useEffect(() => {
    const controls = animate(motionValue, value, { duration: 0.6, ease: "easeOut" });
    return () => controls.stop();
  }, [motionValue, value]);
  return <motion.span className="tabular-nums">{text}</motion.span>;
}

interface MetricProps {
  label: string;
  children: ReactNode;
}

function Metric({ label, children }: MetricProps) {
  return (
    <span className="hidden items-baseline gap-1.5 lg:inline-flex">
      <span className="text-xs text-tertiary">{label}</span>
      <span className="font-mono text-sm font-medium text-primary">{children}</span>
    </span>
  );
}

/** One line of run chrome: where you are, how the run is going, and the controls. */
export function RunBar({ state, playing, detail, issuesOpen, issueCount, theme, onHome, onOpenIssues, onTogglePlaying, onRestart, onTheme }: RunBarProps) {
  const time = state.time;
  const live = state.concurrentBrowsers ?? state.agents.filter((agent) => agent.phase === "running").length;
  const coverage = Math.min(78.2, 8 + time * 2.1);
  const verified = state.findings.filter((finding) => finding.stage >= 4).length;
  const status = state.finished ? "Complete" : state.stalled ? "Stopped" : playing ? "Running" : "Paused";

  return (
    <header className="flex h-[48px] min-w-0 flex-none items-center gap-3 border-b border-subtle px-3 sm:gap-5 sm:px-4">
      <nav className="flex min-w-0 items-center gap-2 text-base" aria-label="Breadcrumb">
        <span className="size-2 flex-none rounded-full bg-signal" />
        <span className="font-semibold text-primary">Sentra</span>
        {state.meta.project === null ? null : (
          <>
            <span className="hidden text-disabled sm:inline">/</span>
            <span className="hidden truncate text-tertiary sm:inline">{state.meta.project}</span>
          </>
        )}
        <span className="text-disabled">/</span>
        <button
          type="button"
          onClick={onHome}
          className={`min-w-0 cursor-pointer truncate rounded-xs font-medium focus-visible:shadow-focus ${detail ? "text-tertiary hover:text-primary" : "text-primary"}`}
        >
          {state.meta.title}
        </button>
        {detail ? (
          <>
            <span className="text-disabled">/</span>
            <span className="truncate font-medium text-primary">{detail}</span>
          </>
        ) : null}
      </nav>

      {state.meta.simulated ? (
        <Badge tone="warning" dot>
          Simulated · API offline
        </Badge>
      ) : null}

      <span className="flex-1" />

      <span className="inline-flex items-center gap-2 text-sm">
        <StatusDot status={state.finished ? "success" : playing ? "live" : "paused"} pulse={playing && !state.finished && !state.stalled} />
        <span className="hidden text-secondary sm:inline">{status}</span>
        <span className="font-mono font-medium text-primary tabular-nums">{clock(time)}</span>
      </span>
      <Metric label={state.finished && !state.meta.simulated ? "Peak VMs" : "VMs"}>{live}</Metric>
      {state.meta.simulated ? (
        <>
          <Metric label="Coverage">
            <Ticker value={coverage} format={(value) => `${value.toFixed(1)}%`} />
          </Metric>
          <Metric label="Cost">
            <Ticker value={time * 0.055} format={(value) => `$${value.toFixed(2)}`} />
          </Metric>
        </>
      ) : null}
      <Metric label="Verified">{verified}</Metric>

      <button
        type="button"
        onClick={onOpenIssues}
        aria-pressed={issuesOpen}
        className={`inline-flex h-[30px] cursor-pointer items-center gap-2 rounded-md px-2.5 text-sm font-medium transition-colors focus-visible:shadow-focus ${
          issuesOpen ? "bg-active text-primary" : "text-secondary hover:bg-hover hover:text-primary"
        }`}
      >
        <Icon name="bug" size={13} className={issueCount > 0 ? "text-danger" : ""} />
        Issues
        <motion.span
          key={issueCount}
          initial={{ scale: 1.5 }}
          animate={{ scale: 1 }}
          className={`min-w-[18px] rounded-xs px-1 font-mono text-xs leading-[18px] ${
            issueCount ? "bg-danger-soft text-danger" : "bg-raised text-tertiary"
          }`}
        >
          {issueCount}
        </motion.span>
      </button>

      <span className="inline-flex flex-none items-center gap-0.5 border-l border-subtle pl-3">
        <IconButton icon={playing ? "pause" : "play"} label={playing ? "Pause" : "Resume"} onClick={onTogglePlaying} disabled={state.finished} />
        <IconButton icon="rotate-ccw" label="Replay run" onClick={onRestart} />
        <IconButton icon={theme === "light" ? "moon" : "sun"} label={theme === "light" ? "Dark theme" : "Light theme"} onClick={onTheme} />
      </span>
    </header>
  );
}
