import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ReproResultSchema } from "@sentra/contracts";
import type { ReproResult } from "@sentra/contracts";

const chains = new Map<string, Promise<unknown>>();

/** Validates and appends one `ReproResult` line. Appends to one file are chained so lines never interleave. */
export async function appendReproResult({ path, result }: { path: string; result: ReproResult }): Promise<void> {
  const line = `${JSON.stringify(ReproResultSchema.parse(result))}\n`;
  const previous = chains.get(path) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, line, "utf8");
    });
  chains.set(path, next);
  await next;
}

/** Attempt ids already used in `results.jsonl` (tolerates a missing file and skips unparsable lines). */
export async function readUsedAttemptIds({ path }: { path: string }): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null && "attemptId" in parsed && typeof parsed.attemptId === "string") {
        ids.push(parsed.attemptId);
      }
    } catch {
      // a damaged line is reported by the counting reader, not here
    }
  }
  return ids;
}
