import type { ScreenshotRecord, StepLogEntry } from "@sentra/contracts";
import { runFileUrl } from "../../api/client";

export interface StepScreenshotUrls {
  /** The viewport capture every step may carry. */
  viewport: string | null;
  /** The whole-page capture, only on the final auto-check step. */
  fullPage: string | null;
}

interface FileUrlParams {
  runId: string;
  record: ScreenshotRecord | null;
}

/** The runner stores the absolute path it wrote. The API serves paths relative to the run folder. */
function fileUrlFor({ runId, record }: FileUrlParams): string | null {
  if (!record || record.status !== "captured") return null;
  const path = record.path;
  const marker = `/${runId}/`;
  const at = path.lastIndexOf(marker);
  const relativePath = at >= 0 ? path.slice(at + marker.length) : path.startsWith("/") ? null : path;
  return relativePath === null ? null : runFileUrl({ runId, relativePath });
}

export function stepScreenshotUrls({ runId, entry }: { runId: string; entry: StepLogEntry }): StepScreenshotUrls {
  return {
    viewport: fileUrlFor({ runId, record: entry.screenshot }),
    fullPage: fileUrlFor({ runId, record: entry.fullPageScreenshot ?? null }),
  };
}
