import { useEffect, useState } from "react";
import type { PlanPreview } from "@sentra/contracts";
import { IS_HOSTED_RUN_PAGE, decideLocalPlan } from "../../api/client";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Checkbox } from "../../components/ui/Checkbox";
import { ProgressBar } from "../../components/ui/ProgressBar";
import { Switch } from "../../components/ui/Switch";

/** The pause the runner allows before it approves the plan itself. */
const COUNTDOWN_TICK_MS = 200;

interface ProfileLabel {
  id: string;
  label: string;
}

const PLAN_PROFILES: ProfileLabel[] = [
  { id: "desktop-baseline", label: "Desktop" },
  { id: "mobile-layout", label: "Mobile" },
];

type LocalDecision = "approve" | "cancel";

type DecisionRequestState =
  | { kind: "idle" }
  | { kind: "pending"; decision: LocalDecision }
  | { kind: "error"; message: string };

interface ProfileNameParams {
  preview: PlanPreview;
}

/** Desktop and Mobile, in the preview's order; profiles with no short name are left out of the headline. */
function profileNames({ preview }: ProfileNameParams): string[] {
  const names: string[] = [];
  for (const profileId of preview.profileIds) {
    const name = PLAN_PROFILES.find((profile) => profile.id === profileId)?.label;
    if (name !== undefined && !names.includes(name)) names.push(name);
  }
  return names;
}

interface HeadlineParams {
  preview: PlanPreview;
}

function headlineFor({ preview }: HeadlineParams): string {
  const names = profileNames({ preview });
  const suffix = names.length > 0 ? ` (${names.join(" + ")})` : "";
  return `Found ${preview.pages.length} pages · ${preview.checks} checks${suffix}`;
}

interface OriginHostParams {
  preview: PlanPreview;
}

function originHost({ preview }: OriginHostParams): string | null {
  const first = preview.pages[0];
  if (first === undefined) return null;
  try {
    return new URL(first.url).host;
  } catch {
    return null;
  }
}

interface PageToggleParams {
  page: string;
  checked: boolean;
}

interface ProfileToggleParams {
  profileId: string;
  checked: boolean;
}

export interface PlanPreviewPanelProps {
  preview: PlanPreview;
}

/**
 * The plan preview the runner pauses on after mapping: which pages and profiles the auto-checks will cover,
 * with a countdown to the runner's own approval. Local dashboards can start or cancel early; hosted pages
 * only show the plan because the decision endpoint does not exist there.
 */
export function PlanPreviewPanel({ preview }: PlanPreviewPanelProps) {
  const [now, setNow] = useState(() => Date.now());
  const [selectedPages, setSelectedPages] = useState<string[]>(() => [...new Set(preview.pages.map((page) => page.page))]);
  const [enabledProfileIds, setEnabledProfileIds] = useState<string[]>(() => [...preview.profileIds]);
  const [request, setRequest] = useState<DecisionRequestState>({ kind: "idle" });
  const [decided, setDecided] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const expiresMs = Date.parse(preview.expiresAt);
  const startedMs = Date.parse(preview.createdAt);
  const remainingMs = Math.max(0, expiresMs - now);
  const windowMs = Math.max(1, expiresMs - startedMs);
  // The runner approves on its own at expiry and the detail refresh reports the new state.
  if (preview.state !== "waiting" || decided || remainingMs <= 0) return null;

  const pending = request.kind === "pending";
  const seconds = Math.max(1, Math.ceil(remainingMs / 1000));
  const host = originHost({ preview });
  const toggles = PLAN_PROFILES.filter((profile) => preview.profileIds.includes(profile.id));

  const togglePage = ({ page, checked }: PageToggleParams) => {
    setSelectedPages((current) => (checked ? [...new Set([...current, page])] : current.filter((candidate) => candidate !== page)));
  };

  const toggleProfile = ({ profileId, checked }: ProfileToggleParams) => {
    setEnabledProfileIds((current) =>
      checked ? [...new Set([...current, profileId])] : current.filter((candidate) => candidate !== profileId),
    );
  };

  const decide = async (decision: LocalDecision) => {
    if (request.kind === "pending") return;
    setRequest({ kind: "pending", decision });
    const result = await decideLocalPlan({
      runId: preview.runId,
      decision,
      ...(decision === "approve" ? { pages: selectedPages, profileIds: enabledProfileIds } : {}),
    });
    if (result.kind === "ok") {
      // The runner's answer already carries the new state; the detail refresh is what the rest of the app reads.
      if (result.data.preview.state === "waiting") setRequest({ kind: "idle" });
      else setDecided(true);
      return;
    }
    setRequest({
      kind: "error",
      message: result.kind === "unreachable" ? "Could not reach the local API." : result.message,
    });
  };

  return (
    <div className="absolute inset-0 z-20 flex items-start justify-center overflow-auto p-4 sm:items-center">
      <div aria-hidden="true" className="absolute inset-0 bg-scrim" />
      <section
        aria-label="Plan preview"
        className="relative flex max-h-full w-[min(560px,100%)] flex-col overflow-hidden rounded-lg bg-overlay shadow-lg"
      >
        <header className="flex flex-none items-center gap-2 border-b border-subtle px-4 py-2.5">
          <Badge tone="warning" mono>
            Plan preview
          </Badge>
          <span className="flex-1" />
          <span aria-live="polite" className="font-mono text-xs text-warning tabular-nums">
            Auto-starts in {seconds}s
          </span>
        </header>

        <div className="flex flex-none flex-col gap-1 px-4 pt-3 pb-2">
          <h2 className="m-0 text-lg leading-tight font-semibold text-primary">{headlineFor({ preview })}</h2>
          {host === null ? null : <p className="m-0 font-mono text-xs text-tertiary">{host}</p>}
          <ProgressBar value={(remainingMs / windowMs) * 100} tone="warning" className="mt-2" />
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-2">
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {preview.pages.map((page) => (
              <li key={page.url}>
                <Checkbox
                  checked={selectedPages.includes(page.page)}
                  disabled={pending || IS_HOSTED_RUN_PAGE}
                  onChange={(checked) => togglePage({ page: page.page, checked })}
                  label={<span className="font-mono text-sm">{page.page}</span>}
                />
              </li>
            ))}
          </ul>
        </div>

        <footer className="flex flex-none flex-col gap-2 border-t border-subtle px-4 py-3">
          <div className="flex flex-wrap items-center gap-4">
            {toggles.map((profile) => (
              <Switch
                key={profile.id}
                checked={enabledProfileIds.includes(profile.id)}
                disabled={pending || IS_HOSTED_RUN_PAGE}
                onChange={(checked) => toggleProfile({ profileId: profile.id, checked })}
                label={profile.label}
              />
            ))}
            <span className="flex-1" />
            {IS_HOSTED_RUN_PAGE ? null : (
              <span className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  disabled={pending}
                  loading={request.kind === "pending" && request.decision === "cancel"}
                  onClick={() => void decide("cancel")}
                >
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  disabled={pending}
                  loading={request.kind === "pending" && request.decision === "approve"}
                  onClick={() => void decide("approve")}
                >
                  Start now
                </Button>
              </span>
            )}
          </div>
          {request.kind === "pending" ? (
            <p role="status" className="m-0 text-sm text-secondary">
              {request.decision === "approve" ? "Starting the selected checks…" : "Cancelling the plan…"}
            </p>
          ) : null}
          {request.kind === "error" ? (
            <div role="alert" className="flex flex-col gap-0.5">
              <p className="m-0 line-clamp-2 text-sm text-danger" title={request.message}>
                {request.message}
              </p>
              <p className="m-0 text-sm text-tertiary">The run starts on its own when the countdown ends.</p>
            </div>
          ) : null}
        </footer>
      </section>
    </div>
  );
}
