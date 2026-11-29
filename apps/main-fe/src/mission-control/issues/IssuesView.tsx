import { useMemo, useState } from "react";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import type { SegmentedControlOption } from "../../components/ui/SegmentedControl";
import { Icon } from "../../components/ui/Icon";
import type { IconName } from "../../components/ui/icons";
import type { CustomerType, IssueKind } from "@sentra/contracts";
import { ISSUE_KIND_LABEL, pagePath } from "./format";
import { IssueModal } from "./IssueModal";
import type { IssueView } from "./types";

export interface IssuesViewProps {
  issues: IssueView[];
  /** Issue whose modal is open; null shows the list. */
  openIssueId: string | null;
  time: number;
  onOpenIssue: (issueId: string | null) => void;
}

type KindFilter = IssueKind | "all";
type CustomerFilter = CustomerType | "all";

interface KindStyle {
  icon: IconName;
  tone: string;
}

const KIND_STYLE: Record<IssueKind, KindStyle> = {
  console: { icon: "triangle-alert", tone: "bg-danger-soft text-danger" },
  layout: { icon: "layout-grid", tone: "bg-warning-soft text-warning" },
  link: { icon: "globe", tone: "bg-warning-soft text-warning" },
  check: { icon: "circle-check", tone: "bg-danger-soft text-danger" },
};

const KIND_OPTIONS: SegmentedControlOption<KindFilter>[] = [
  { value: "all", label: "All" },
  { value: "console", label: "Console" },
  { value: "layout", label: "Layout" },
  { value: "link", label: "Links" },
  { value: "check", label: "Checks" },
];

const CUSTOMER_OPTIONS: SegmentedControlOption<CustomerFilter>[] = [
  { value: "all", label: "All" },
  { value: "Desktop", label: "Desktop" },
  { value: "Mobile", label: "Mobile" },
];

interface IssueRowProps {
  view: IssueView;
  onOpen: () => void;
}

function IssueRow({ view, onOpen }: IssueRowProps) {
  const { group } = view;
  const style = KIND_STYLE[group.kind];
  const path = group.pages[0] === undefined ? "Page not recorded" : pagePath({ page: group.pages[0] });
  const extra = group.pages.length > 1 ? `+${group.pages.length - 1}` : null;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="grid w-full cursor-pointer grid-cols-[22px_minmax(0,1fr)_auto_14px] items-center gap-x-3 border-b border-subtle px-4 py-2 text-left transition-colors duration-140 hover:bg-hover focus-visible:shadow-focus md:grid-cols-[22px_minmax(0,1fr)_minmax(0,170px)_96px_64px_14px]"
    >
      <span className={`inline-flex size-[22px] items-center justify-center rounded-sm ${style.tone}`} title={ISSUE_KIND_LABEL[group.kind]}>
        <Icon name={style.icon} size={13} />
      </span>
      <span className="min-w-0 truncate text-base font-medium text-primary">{group.title}</span>
      <span className="hidden min-w-0 items-center gap-1.5 md:inline-flex">
        <span className="min-w-0 truncate font-mono text-xs text-secondary">{path}</span>
        {extra === null ? null : <span className="flex-none rounded-xs bg-raised px-1 font-mono text-2xs text-tertiary">{extra}</span>}
      </span>
      <span className="hidden truncate font-mono text-2xs text-tertiary md:inline">{group.customerTypes.join(" · ")}</span>
      <span className="hidden text-right font-mono text-2xs text-tertiary md:inline">
        {group.pages.length > 1 ? `${group.pages.length} pages` : ""}
      </span>
      <Icon name="chevron-right" size={13} className="text-tertiary" />
    </button>
  );
}

interface EmptyStateProps {
  title: string;
  description: string;
}

function EmptyState({ title, description }: EmptyStateProps) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
      <Icon name="circle-check" size={22} className="text-tertiary" />
      <p className="m-0 text-lg font-medium text-primary">{title}</p>
      <p className="m-0 max-w-[46ch] text-sm leading-relaxed text-secondary">{description}</p>
    </div>
  );
}

/** Every issue the run found, grouped by kind and message, with the evidence in a modal. */
export function IssuesView({ issues, openIssueId, time, onOpenIssue }: IssuesViewProps) {
  const [kind, setKind] = useState<KindFilter>("all");
  const [customer, setCustomer] = useState<CustomerFilter>("all");

  const sorted = useMemo(
    () =>
      [...issues].sort(
        (a, b) => b.group.pages.length - a.group.pages.length || a.group.title.localeCompare(b.group.title),
      ),
    [issues],
  );
  const filtered = sorted.filter(
    (view) =>
      (kind === "all" || view.group.kind === kind) &&
      (customer === "all" || view.group.customerTypes.includes(customer)),
  );
  const openView = openIssueId === null ? undefined : issues.find((view) => view.group.id === openIssueId);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex flex-none flex-wrap items-center gap-x-4 gap-y-2 border-b border-subtle px-4 py-2.5">
        <div className="flex items-baseline gap-2">
          <h1 className="m-0 text-lg font-semibold text-primary">Issues</h1>
          <span className="font-mono text-xs text-tertiary">{issues.length}</span>
        </div>
        <span className="flex-1" />
        <div className="flex items-center gap-2">
          <span className="text-sm text-tertiary">Kind</span>
          <SegmentedControl options={KIND_OPTIONS} value={kind} onChange={setKind} size="sm" />
        </div>
        <div className="flex items-center gap-2">
          <span className="text-sm text-tertiary">Customer</span>
          <SegmentedControl options={CUSTOMER_OPTIONS} value={customer} onChange={setCustomer} size="sm" />
        </div>
        <span className="font-mono text-2xs text-tertiary">Most pages first</span>
      </header>

      <div className="min-h-0 flex-1 overflow-auto">
        {issues.length === 0 ? (
          <EmptyState
            title="No issues found"
            description="Every check the run completed passed. Issues appear here as soon as an execution fails."
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            title="No issues match these filters"
            description="Change the kind or customer filter to see the rest of the run's issues."
          />
        ) : (
          <div role="list" aria-label="Issues">
            {filtered.map((view) => (
              <div role="listitem" key={view.group.id}>
                <IssueRow view={view} onOpen={() => onOpenIssue(view.group.id)} />
              </div>
            ))}
          </div>
        )}
      </div>

      {openView ? <IssueModal key={openView.group.id} view={openView} time={time} onClose={() => onOpenIssue(null)} /> : null}
    </div>
  );
}
