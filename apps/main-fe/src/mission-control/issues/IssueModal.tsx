import { motion } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Icon } from "../../components/ui/Icon";
import { IconButton } from "../../components/ui/IconButton";
import { AGENTS } from "../sim";
import { DesktopWindow, PhoneWindow } from "../screens/windows";
import { ShotFrame } from "../screens/ShotFrame";
import { SimScreen } from "../screens/SimScreen";
import type { Platform } from "../types";
import { ISSUE_KIND_LABEL, externalHref, issueMarkdown, pagePath } from "./format";
import type { IssueEvidence, IssueStepEvidence, IssueView } from "./types";

export interface IssueModalProps {
  view: IssueView;
  /** Demo-seconds, for the simulation's animated screens. */
  time: number;
  onClose: () => void;
}

interface CarouselItem {
  evidence: IssueEvidence;
  step: IssueStepEvidence;
}

interface CopyParams {
  text: string;
  which: "issue" | "details";
}

const PHONE_PLATFORM: Platform = {
  os: "ios",
  icon: "apple",
  label: "iOS",
  version: "Emulated",
  app: "Chromium",
  window: "phone",
  device: "Mobile",
};

const DESKTOP_PLATFORM: Platform = {
  os: "macos",
  icon: "apple",
  label: "Chromium",
  version: "Chromium",
  app: "Chrome",
  window: "browser",
};

/** A grouped issue shows one shot per affected page; a single-page issue shows every step. */
function carouselItems({ view }: { view: IssueView }): CarouselItem[] {
  const perPage = view.group.pages.length > 1;
  return view.evidence.flatMap((evidence) => {
    const steps = perPage ? evidence.steps.slice(0, 1) : evidence.steps;
    return steps.map((step) => ({ evidence, step }));
  });
}

function NoShot({ reason }: { reason: string }) {
  return (
    <div className="flex h-[240px] items-center justify-center gap-2 bg-sunken text-tertiary">
      <Icon name="image" size={16} />
      <span className="text-sm">{reason}</span>
    </div>
  );
}

interface SimulatedShotProps {
  evidence: IssueEvidence;
  time: number;
}

function SimulatedShot({ evidence, time }: SimulatedShotProps) {
  const agent = AGENTS.find((candidate) => candidate.id === evidence.simulatedAgentId);
  if (!agent) return <NoShot reason="The demo screen for this step is unavailable." />;
  const screen = <SimScreen agent={agent} time={time} />;
  if (agent.platform.window === "phone") {
    return (
      <div className="flex h-[440px] justify-center">
        <PhoneWindow platform={agent.platform} address={agent.url}>
          {screen}
        </PhoneWindow>
      </div>
    );
  }
  return (
    <div className="relative mx-auto aspect-video w-full max-w-[760px]">
      <DesktopWindow platform={agent.platform} id={agent.id} address={agent.url}>
        {screen}
      </DesktopWindow>
    </div>
  );
}

interface StepShotProps extends SimulatedShotProps {
  step: IssueStepEvidence;
}

/** The evidence image: whole viewport shot, or the whole page in a scrolling frame. Phone shots get a phone frame. */
function StepShot({ evidence, step, time }: StepShotProps) {
  if (step.screenshotUrl === null) {
    if (evidence.simulatedAgentId !== undefined) return <SimulatedShot evidence={evidence} time={time} />;
    return <NoShot reason="No screenshot was captured for this step." />;
  }
  const viewport = step.viewport ?? { width: 1280, height: 800 };
  const mobile = viewport.width < 600 || evidence.customerType === "Mobile";
  const scroll = step.fullPageScreenshotUrl !== null;
  const shot = (
    <ShotFrame
      url={step.screenshotUrl}
      viewport={viewport}
      fullPageUrl={step.fullPageScreenshotUrl}
      allowFullPage={scroll}
      clickPoint={step.clickPoint}
      agent={evidence.agent ?? "functional"}
      box={step.box}
    />
  );
  if (mobile) {
    return (
      <div className="flex h-[440px] justify-center">
        <PhoneWindow platform={PHONE_PLATFORM} address={pagePath({ page: evidence.page })}>
          {shot}
        </PhoneWindow>
      </div>
    );
  }
  return (
    <div
      className={`relative mx-auto w-full max-w-[760px] ${scroll ? "h-[520px]" : ""}`}
      style={scroll ? undefined : { aspectRatio: `${viewport.width} / ${viewport.height}` }}
    >
      <DesktopWindow platform={DESKTOP_PLATFORM} id="" address={pagePath({ page: evidence.page })}>
        {shot}
      </DesktopWindow>
    </div>
  );
}

/** Issue detail: what happened, the evidence carousel, and the raw error in a collapsed block. */
export function IssueModal({ view, time, onClose }: IssueModalProps) {
  const { group } = view;
  const items = useMemo(() => carouselItems({ view }), [view]);
  const [index, setIndex] = useState(0);
  const [copied, setCopied] = useState<"none" | "issue" | "details">("none");
  const dialogRef = useRef<HTMLElement>(null);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const current = items[Math.min(index, Math.max(0, items.length - 1))];

  useEffect(() => {
    dialogRef.current?.focus();
    return () => {
      if (resetTimer.current !== null) clearTimeout(resetTimer.current);
    };
  }, []);

  const copy = ({ text, which }: CopyParams) => {
    const clipboard = navigator.clipboard;
    if (!clipboard) return;
    void clipboard
      .writeText(text)
      .then(() => {
        setCopied(which);
        if (resetTimer.current !== null) clearTimeout(resetTimer.current);
        resetTimer.current = setTimeout(() => setCopied("none"), 1600);
      })
      .catch(() => setCopied("none"));
  };

  const href = group.pages[0] === undefined ? null : externalHref({ page: group.pages[0] });

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="absolute inset-0 z-40 flex items-center justify-center p-4"
    >
      <button type="button" aria-label="Close issue" onClick={onClose} className="absolute inset-0 cursor-default bg-scrim" />
      <motion.section
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="issue-modal-title"
        initial={{ opacity: 0, y: 12, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ type: "spring", stiffness: 320, damping: 32 }}
        className="relative z-10 flex max-h-[min(92vh,940px)] w-[min(980px,100%)] flex-col overflow-hidden rounded-lg bg-overlay shadow-lg outline-none"
      >
        <header className="flex flex-none items-start gap-3 border-b border-subtle px-4 py-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={group.kind === "layout" || group.kind === "link" ? "warning" : "danger"} mono>
                {ISSUE_KIND_LABEL[group.kind]}
              </Badge>
              <span className="font-mono text-2xs text-tertiary">{group.customerTypes.join(" · ")}</span>
              {group.pages.length > 1 ? (
                <span className="font-mono text-2xs text-tertiary">{group.pages.length} pages affected</span>
              ) : null}
            </div>
            <h2 id="issue-modal-title" className="m-0 text-xl leading-tight font-semibold tracking-tight text-primary">
              {group.title}
            </h2>
          </div>
          <IconButton icon="x" label="Close issue" onClick={onClose} />
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <section className="grid gap-3 border-b border-subtle px-4 py-4 md:grid-cols-2 md:gap-8">
            <div className="flex min-w-0 flex-col gap-1">
              <h3 className="m-0 text-sm font-medium text-tertiary">What happened</h3>
              <p className="m-0 text-md leading-relaxed text-primary">{group.what}</p>
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <h3 className="m-0 text-sm font-medium text-tertiary">Expected</h3>
              <p className="m-0 text-md leading-relaxed text-secondary">{group.expected}</p>
            </div>
          </section>

          <section className="flex flex-col gap-2.5 border-b border-subtle px-4 py-4">
            <div className="flex items-center gap-2">
              <h3 className="m-0 text-sm font-medium text-tertiary">Evidence</h3>
              <span className="flex-1" />
              {items.length > 1 ? (
                <>
                  <IconButton
                    icon="chevron-left"
                    label="Previous screenshot"
                    size="sm"
                    disabled={index === 0}
                    onClick={() => setIndex((value) => Math.max(0, value - 1))}
                  />
                  <span className="font-mono text-2xs text-tertiary tabular-nums">
                    {index + 1} / {items.length}
                  </span>
                  <IconButton
                    icon="chevron-right"
                    label="Next screenshot"
                    size="sm"
                    disabled={index >= items.length - 1}
                    onClick={() => setIndex((value) => Math.min(items.length - 1, value + 1))}
                  />
                </>
              ) : null}
            </div>
            {current ? (
              <>
                <div className="overflow-hidden rounded-md bg-sunken">
                  <StepShot evidence={current.evidence} step={current.step} time={time} />
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                  {current.step.failing ? <Badge tone="danger" mono>Failing step</Badge> : null}
                  <span className="min-w-0 text-primary">{current.step.label}</span>
                  <span className="font-mono text-2xs text-tertiary">{pagePath({ page: current.evidence.page })}</span>
                </div>
              </>
            ) : (
              <NoShot reason="No steps were recorded for this issue." />
            )}
          </section>

          <section className="flex flex-col gap-2 border-b border-subtle px-4 py-4">
            <h3 className="m-0 text-sm font-medium text-tertiary">Affected pages</h3>
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
              {view.evidence.map((evidence) => {
                const target = externalHref({ page: evidence.page });
                return (
                  <li key={evidence.executionKey} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
                    <Icon name="globe" size={11} className="flex-none text-tertiary" />
                    {target === null ? (
                      <span className="min-w-0 truncate font-mono text-xs text-primary">{pagePath({ page: evidence.page })}</span>
                    ) : (
                      <a href={target} target="_blank" rel="noreferrer" className="min-w-0 truncate font-mono text-xs">
                        {pagePath({ page: evidence.page })}
                      </a>
                    )}
                    <span className="font-mono text-2xs text-tertiary">{evidence.customerType}</span>
                    <span className="font-mono text-2xs text-tertiary">{evidence.executionKey}</span>
                  </li>
                );
              })}
            </ul>
          </section>

          <section className="px-4 py-4">
            <details className="rounded-md bg-sunken px-3 py-2 inset-ring-1 inset-ring-subtle">
              <summary className="cursor-pointer text-sm font-medium text-secondary select-none">Technical details</summary>
              <div className="mt-2 flex items-start gap-2">
                <pre className="m-0 min-w-0 flex-1 overflow-auto font-mono text-xs leading-relaxed whitespace-pre-wrap text-secondary">
                  {group.observed}
                </pre>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={copied === "details" ? "check" : "copy"}
                  onClick={() => copy({ text: group.observed, which: "details" })}
                >
                  {copied === "details" ? "Copied" : "Copy"}
                </Button>
              </div>
            </details>
          </section>
        </div>

        <footer className="flex flex-none flex-wrap items-center gap-2 border-t border-subtle px-4 py-3">
          <Button
            variant="secondary"
            iconRight="external-link"
            disabled={href === null}
            onClick={() => {
              if (href !== null) window.open(href, "_blank", "noreferrer");
            }}
          >
            Open page
          </Button>
          <Button
            variant="primary"
            icon={copied === "issue" ? "check" : "copy"}
            onClick={() => copy({ text: issueMarkdown({ view }), which: "issue" })}
          >
            {copied === "issue" ? "Copied" : "Copy issue"}
          </Button>
          <span className="flex-1" />
          <span className="font-mono text-2xs text-tertiary">Esc to close</span>
        </footer>
      </motion.section>
    </motion.div>
  );
}
