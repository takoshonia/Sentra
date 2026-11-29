import type { MouseEvent, ReactNode } from "react";
import { Icon } from "../../components/ui/Icon";
import { IconButton } from "../../components/ui/IconButton";
import { StatusDot } from "../../components/ui/StatusDot";
import type { StatusDotStatus } from "../../components/ui/StatusDot";
import type { AgentKey, AgentStatus, Platform, PlatformOs } from "../types";
import { agentColorVars } from "./cssVars";
import type { CssVars } from "./cssVars";
import { PlatformChip } from "./PlatformChip";
import { DesktopWindow, PhoneMeta, PhoneWindow } from "./windows";

/** Tile status: the simulation's agent statuses, plus two the design system also shows. */
export type AgentScreenStatus = AgentStatus | "failed" | "paused";

export interface AgentScreenProps {
  agent?: AgentKey;
  id?: string;
  name?: string;
  url?: string;
  platform?: Platform;
  status?: AgentScreenStatus;
  /** Current action, shown in the footer. */
  action?: string;
  elapsed?: string | null;
  /** 0–100. */
  progress?: number;
  findings?: number;
  /** Small device label next to the title, e.g. "Mobile · 390 × 844". */
  viewLabel?: string;
  /** Status badges and controls at the end of the header, after the elapsed clock. */
  headerRight?: ReactNode;
  expanded?: boolean;
  /** Stretch to the parent's height instead of keeping the desk's aspect ratio. */
  fill?: boolean;
  selected?: boolean;
  onExpand?: () => void;
  onSelect?: () => void;
  /** CSS aspect-ratio of the desk in the collapsed tile. */
  aspect?: string;
  /** The virtual computer's content, usually `<SimScreen />`. */
  children?: ReactNode;
  className?: string;
}

const STATUS_DOT: Record<AgentScreenStatus, StatusDotStatus> = {
  running: "live",
  found: "danger",
  done: "success",
  failed: "danger",
  queued: "idle",
  paused: "paused",
};

const AGENT_NAMES: Record<AgentKey, string> = {
  functional: "Functional",
  exploratory: "Exploratory",
  security: "Security",
  mobile: "Mobile",
  visual: "Visual",
  performance: "Performance",
  api: "API",
  chaos: "Chaos user",
  repro: "Reproduction",
  verify: "Verification",
};

const DESK_TINT: Record<PlatformOs, string> = {
  macos: "bg-[radial-gradient(130%_100%_at_85%_0%,var(--tint-macos),transparent_62%)]",
  windows: "bg-[radial-gradient(130%_100%_at_85%_0%,var(--tint-windows),transparent_62%)]",
  linux: "bg-[radial-gradient(130%_100%_at_85%_0%,var(--tint-linux),transparent_62%)]",
  ios: "bg-[radial-gradient(130%_100%_at_85%_0%,var(--tint-ios),transparent_62%)]",
  android: "bg-[radial-gradient(130%_100%_at_85%_0%,var(--tint-android),transparent_62%)]",
};

const DEFAULT_PLATFORM: Platform = { os: "macos", icon: "apple", label: "macOS", version: "macOS 14", app: "Chrome", window: "browser" };

function ringClass(status: AgentScreenStatus, selected: boolean): string {
  if (status === "found") return "shadow-glow-danger";
  if (selected) return "shadow-tile-selected";
  return "shadow-tile-ring hover:shadow-tile-ring-hover";
}

/** Tile header with platform chip, a desk with a real-looking window, footer with the current action. */
export function AgentScreen({
  agent = "functional",
  id = "",
  name,
  url = "",
  platform,
  status = "running",
  action,
  elapsed,
  progress,
  findings = 0,
  viewLabel,
  headerRight,
  expanded = false,
  fill = false,
  selected = false,
  onExpand,
  onSelect,
  aspect = "16 / 10",
  children,
  className = "",
}: AgentScreenProps) {
  const running = status === "running";
  const resolvedPlatform = platform ?? DEFAULT_PLATFORM;
  const address = resolvedPlatform.address ?? url;
  const isPhone = resolvedPlatform.window === "phone";
  const rootStyle: CssVars = agentColorVars(agent);
  const deskStyle: CssVars = expanded || fill ? {} : { aspectRatio: aspect };
  const progressStyle: CssVars = { width: `${progress ?? 0}%` };
  const handleExpand = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onExpand?.();
  };
  return (
    <article
      onClick={onSelect}
      className={`@container flex min-w-0 flex-col overflow-hidden rounded-lg bg-panel transition-shadow duration-220 ease-out-mc ${ringClass(status, selected)} ${
        onSelect ? "cursor-pointer" : "cursor-default"
      } ${status === "queued" ? "opacity-60" : "opacity-100"} ${fill ? "h-full" : ""} ${className}`}
      style={rootStyle}
    >
      <header
        className={`flex flex-none items-center border-b border-subtle pr-[5px] pl-[11px] ${expanded ? "h-[40px] gap-[8px]" : "h-[34px] gap-[6px]"}`}
      >
        <StatusDot status={STATUS_DOT[status]} size={7} />
        <span className="flex-none font-mono text-[11px] leading-none font-medium whitespace-nowrap text-(--c)">{id}</span>
        <span
          className={`min-w-0 overflow-hidden font-sans leading-none text-ellipsis whitespace-nowrap text-primary ${
            expanded ? "text-[13.5px] font-semibold" : "text-[12px] font-medium"
          }`}
        >
          {name ?? AGENT_NAMES[agent]}
        </span>
        {viewLabel ? (
          <span className="mc-view-label flex-none font-mono text-[10.5px] leading-none whitespace-nowrap text-tertiary">{viewLabel}</span>
        ) : null}
        <PlatformChip platform={resolvedPlatform} full={expanded} />
        <span className="flex-1" />
        {findings > 0 ? (
          <span className="inline-flex flex-none items-center gap-[3px] rounded-[3px] bg-danger-soft px-[5px] py-[3px] font-mono text-[11px] leading-none font-semibold text-danger">
            <Icon name="bug" size={11} />
            {findings}
          </span>
        ) : null}
        {headerRight ? <div className="flex flex-none items-center gap-[6px]">{headerRight}</div> : null}
        {elapsed ? <span className="mc-tile-clock flex-none font-mono text-[11px] leading-none text-tertiary tabular-nums">{elapsed}</span> : null}
        {onExpand ? (
          <IconButton icon={expanded ? "minimize-2" : "maximize-2"} label={expanded ? "Collapse" : "Expand"} size="sm" onClick={handleExpand} />
        ) : (
          <span className="w-[6px]" />
        )}
      </header>
      <div
        className={`relative min-h-0 overflow-hidden bg-desk ${DESK_TINT[resolvedPlatform.os]} ${expanded || fill ? "flex-1" : "flex-none"}`}
        style={deskStyle}
      >
        {isPhone ? (
          <div className={`absolute flex items-center justify-center ${expanded ? "inset-[18px] gap-[32px]" : "inset-[9px] gap-[14px]"}`}>
            <PhoneWindow platform={resolvedPlatform} address={address} running={running}>
              {children}
            </PhoneWindow>
            <PhoneMeta platform={resolvedPlatform} big={expanded} />
          </div>
        ) : (
          <div className={`absolute ${expanded ? "inset-[18px]" : "inset-[9px]"}`}>
            <DesktopWindow platform={resolvedPlatform} id={id} address={address} big={expanded} running={running}>
              {children}
            </DesktopWindow>
          </div>
        )}
      </div>
      <footer className={`relative flex flex-none items-center gap-[6px] border-t border-subtle px-[11px] ${expanded ? "h-[32px]" : "h-[28px]"}`}>
        <span className="font-mono text-[11px] leading-none font-medium text-(--c)">›</span>
        <span
          className={`min-w-0 flex-1 overflow-hidden font-mono text-[11.5px] leading-none text-ellipsis whitespace-nowrap ${
            status === "found" ? "text-danger" : "text-secondary"
          }`}
        >
          {action}
        </span>
        {running ? <span className="h-[11px] w-[5px] animate-blink bg-(--c)" /> : null}
        {progress !== undefined ? (
          <span className="absolute bottom-0 left-0 h-[2px] bg-(--c) opacity-85 transition-[width] duration-360 ease-out-mc" style={progressStyle} />
        ) : null}
      </footer>
    </article>
  );
}
