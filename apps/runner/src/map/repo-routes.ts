import { createHash } from "node:crypto";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { RouteMapSchema } from "@sentra/contracts";
import type { Route, RouteMap } from "@sentra/contracts";

interface Token { text: string; literal: boolean }
interface Source { path: string; tokens: Token[]; dependencies: string[]; gaps: string[] }
interface RouteCandidate { pattern: string; source: string }
export interface DiscoverRepoRoutesParams { repoPath: string; runId: string; appUrl: string }
interface ParseContext { source: Source; candidates: RouteCandidate[]; gaps: Set<string> }
interface ObjectRange { start: number; end: number; parent: string }
const SCRIPT = /\.(?:[cm]?[jt]sx?)$/;
const OMIT = new Set(["node_modules", ".git", ".sentra", "dist", "build", "coverage", ".next"]);

/** Lex only; never evaluate or import the app under test. */
function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const expression = /\/\*[\s\S]*?\*\/|\/\/[^\n\r]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[A-Za-z_$][\w$]*|\.\.\.|[^\s]/g;
  for (const match of text.matchAll(expression)) {
    const value = match[0];
    if (value.startsWith("//") || value.startsWith("/*")) continue;
    const quote = value[0];
    const quoted = quote === '"' || quote === "'" || quote === "`";
    // Escaped/template expressions require a real evaluator; retain them as unresolved syntax.
    const literal = quoted && !value.includes("\\") && !(quote === "`" && value.includes("${"));
    tokens.push({ text: literal ? value.slice(1, -1) : value, literal });
  }
  return tokens;
}

function paired(tokens: Token[], start: number): number {
  const open = tokens[start]?.text;
  const close = open === "{" ? "}" : open === "[" ? "]" : open === "(" ? ")" : null;
  if (close === null) return start;
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    const token = tokens[index];
    if (token?.literal) continue;
    if (token?.text === open) depth++;
    if (token?.text === close && --depth === 0) return index;
  }
  return tokens.length - 1;
}

function pathUnder(parent: string, child: string): string {
  if (child.startsWith("/")) return child;
  return `${parent.replace(/\/$/, "")}/${child}`.replace(/\/{2,}/g, "/") || "/";
}

function addCandidate(context: ParseContext, pattern: string): void {
  if (!pattern.startsWith("/")) pattern = pathUnder("/", pattern);
  if (pattern.startsWith("//") || pattern.includes("://") || pattern.includes("#")) {
    context.gaps.add(`${context.source.path}: unsupported route path ${pattern}`);
    return;
  }
  context.candidates.push({ pattern, source: context.source.path });
}

function parseObjects(context: ParseContext, range: ObjectRange): void {
  const tokens = context.source.tokens;
  for (let index = range.start; index < range.end; index++) {
    if (tokens[index]?.text !== "{" || tokens[index]?.literal) continue;
    const end = paired(tokens, index);
    let child: string | undefined;
    let unresolvedPath = false;
    let isIndex = false;
    let children: ObjectRange | undefined;
    for (let field = index + 1; field < end; field++) {
      const key = tokens[field]?.text;
      if (tokens[field + 1]?.text === ":") {
        const value = tokens[field + 2];
        if (key === "path") {
          if (value?.literal && [",", "}"].includes(tokens[field + 3]?.text ?? "")) child = value.text;
          else {
            unresolvedPath = true;
            context.gaps.add(`${context.source.path}: computed object route path; descendants unresolved`);
          }
        }
        if (key === "index" && value?.text === "true") isIndex = true;
        if (key === "children" && value?.text !== "[") context.gaps.add(`${context.source.path}: nonliteral children are unresolved`);
        if (key === "children" && value?.text === "[") {
          children = { start: field + 3, end: paired(tokens, field + 2), parent: "" };
        }
      }
      if (tokens[field]?.text === "...") context.gaps.add(`${context.source.path}: spread route configuration is unresolved`);
      if (!tokens[field]?.literal && ["{", "[", "("].includes(tokens[field]?.text ?? "")) field = paired(tokens, field);
    }
    const pattern = child === undefined ? range.parent : pathUnder(range.parent, child);
    if (!unresolvedPath && (child !== undefined || isIndex)) addCandidate(context, pattern);
    if (!unresolvedPath && children !== undefined) parseObjects(context, { ...children, parent: pattern });
    index = end;
  }
}

function parseElements(context: ParseContext): void {
  const tokens = context.source.tokens;
  const parents: string[] = ["/"];
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index]?.text !== "<" || tokens[index]?.literal) continue;
    if (tokens[index + 1]?.text === "/" && tokens[index + 2]?.text === "Route") {
      if (parents.length > 1) parents.pop();
      continue;
    }
    if (tokens[index + 1]?.text !== "Route") continue;
    let child: string | undefined;
    let isIndex = false;
    let end = index + 2;
    for (; end < tokens.length && tokens[end]?.text !== ">"; end++) {
      const key = tokens[end]?.text;
      if (key === "index") isIndex = tokens[end + 1]?.text !== "=" || tokens[end + 3]?.text === "true";
      if (key === "path" && tokens[end + 1]?.text === "=") {
        const value = tokens[end + 2];
        const expressionValue = tokens[end + 3];
        if (value?.literal) child = value.text;
        else if (value?.text === "{" && expressionValue?.literal && tokens[end + 4]?.text === "}") child = expressionValue.text;
        else context.gaps.add(`${context.source.path}: computed JSX route path (manifest expansion attempted separately)`);
      }
      if (tokens[end]?.text === "{") end = paired(tokens, end);
    }
    const parent = parents.at(-1) ?? "/";
    const pattern = child === undefined ? parent : pathUnder(parent, child);
    if (child !== undefined || isIndex) addCandidate(context, pattern);
    if (tokens[end - 1]?.text !== "/") parents.push(pattern);
    index = end;
  }
}

async function sourcePaths(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const groups = await Promise.all(entries.map(async (entry) => {
    if (OMIT.has(entry.name) || entry.isSymbolicLink()) return [];
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return sourcePaths(path);
    return entry.isFile() && SCRIPT.test(entry.name) && !/\.(test|spec)\./.test(entry.name) ? [path] : [];
  }));
  return groups.flat().sort();
}

interface ResolveImportParams { root: string; from: string; specifier: string }
async function resolveImport({ root, from, specifier }: ResolveImportParams): Promise<string | null> {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(root, dirname(from), specifier);
  const extensions = ["", ".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs", ".json", ".css", ".scss", "/index.ts", "/index.tsx", "/index.js", "/index.jsx"];
  const bases = /\.[cm]?js$/.test(base) ? [base.replace(/\.[cm]?js$/, ".ts"), base.replace(/\.js$/, ".tsx"), base] : [base];
  for (const candidateBase of bases) for (const suffix of extensions) {
    try {
      const candidate = await realpath(candidateBase + suffix);
      const local = relative(root, candidate);
      if (isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) continue;
      if ((await stat(candidate)).isFile()) return local.split("\\").join("/");
    } catch { /* Try the next literal local module resolution. */ }
  }
  return null;
}

function importSpecifiers(tokens: Token[]): string[] {
  const imports: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token?.literal) continue;
    const next = tokens[index + 1];
    if (token?.text === "from" && next?.literal) imports.push(next.text);
    if (["import", "require"].includes(token?.text ?? "")) {
      if (next?.literal) imports.push(next.text);
      if (next?.text === "(" && tokens[index + 2]?.literal) imports.push(tokens[index + 2]?.text ?? "");
    }
  }
  return [...new Set(imports)];
}

interface DependencyGraphParams { source: string; sources: Map<string, Source> }
function dependencyGraph({ source, sources }: DependencyGraphParams): string[] {
  const visited = new Set<string>();
  const pending = [source];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || visited.has(current)) continue;
    visited.add(current);
    pending.push(...(sources.get(current)?.dependencies ?? []));
  }
  visited.delete(source);
  return [...visited].sort();
}

/** React Router literals only. Unsupported/computed constructs are retained as discovery gaps. */
export async function discoverRepoRoutes({ repoPath, runId, appUrl }: DiscoverRepoRoutesParams): Promise<RouteMap> {
  const root = await realpath(repoPath);
  const origin = new URL(appUrl).origin;
  const paths = await sourcePaths(root);
  const sources = new Map<string, Source>();
  const gaps = new Set<string>([
    "Static discovery is limited to literal Route JSX, literal React Router object arrays and direct static manifests; aliases, re-exports, computed paths, custom wrappers and file-based routing may require crawl-only discovery",
    "Source scanning excludes generated/build/dependency directories, symlinks and test files; route discovery is not guaranteed complete",
  ]);
  for (const absolute of paths) {
    const path = relative(root, absolute).split("\\").join("/");
    const tokens = tokenize(await readFile(absolute, "utf8"));
    const source: Source = { path, tokens, dependencies: [], gaps: [] };
    for (const specifier of importSpecifiers(tokens)) {
      const dependency = await resolveImport({ root, from: path, specifier });
      if (dependency !== null) source.dependencies.push(dependency);
      else if (specifier.startsWith(".") || specifier.startsWith("@/") || specifier.startsWith("~/")) source.gaps.push(`unresolved import ${specifier}`);
    }
    if (tokens.some((token, index) => token.text === "import" && tokens[index + 1]?.text === "(" && !tokens[index + 2]?.literal)) source.gaps.push("computed dynamic import");
    sources.set(path, source);
  }
  const candidates: RouteCandidate[] = [];
  let supported = false;
  for (const source of sources.values()) {
    const imports = importSpecifiers(source.tokens);
    if (!imports.some((name) => name === "react-router-dom" || name === "react-router")) continue;
    supported = true;
    const context: ParseContext = { source, candidates, gaps };
    parseElements(context);
    const tokens = source.tokens;
    for (let index = 0; index < tokens.length; index++) {
      if (["createBrowserRouter", "createHashRouter", "createMemoryRouter", "useRoutes"].includes(tokens[index]?.text ?? "") && tokens[index + 1]?.text === "(") {
        const argument = tokens[index + 2];
        if (argument?.text === "[") parseObjects(context, { start: index + 3, end: paired(tokens, index + 2), parent: "/" });
        else if (argument !== undefined) {
          const declaration = tokens.findIndex((token, position) => token.text === argument.text && tokens[position + 1]?.text === "=" && tokens[position + 2]?.text === "[");
          if (declaration >= 0) parseObjects(context, { start: declaration + 3, end: paired(tokens, declaration + 2), parent: "/" });
          else gaps.add(`${source.path}: unresolved router argument ${argument.text}`);
        }
      }
      // Static imported manifests expanded by `MANIFEST.map(... <Route ...>)`.
      if (tokens[index + 1]?.text !== "." || tokens[index + 2]?.text !== "map" || tokens[index + 3]?.text !== "(") continue;
      const end = paired(tokens, index + 3);
      if (!tokens.slice(index + 4, end).some((token, offset, slice) => token.text === "<" && slice[offset + 1]?.text === "Route")) continue;
      const name = tokens[index]?.text;
      let found = false;
      for (const dependency of [source.path, ...source.dependencies]) {
        const manifest = sources.get(dependency);
        if (manifest === undefined) continue;
        const declaration = manifest.tokens.findIndex((token, position) => token.text === name && manifest.tokens[position + 1]?.text === "=" && manifest.tokens[position + 2]?.text === "[");
        if (declaration < 0) continue;
        found = true;
        const before = candidates.length;
        parseObjects({ source: manifest, candidates, gaps }, { start: declaration + 3, end: paired(manifest.tokens, declaration + 2), parent: "/" });
        for (const candidate of candidates.slice(before)) candidates.push({ ...candidate, source: source.path });
      }
      if (!found) gaps.add(`${source.path}: unresolved route manifest ${name}`);
      else gaps.add(`${source.path}: manifest paths resolved; generated route element/source association remains unknown`);
    }
    if (imports.includes("react-router") && !tokens.some((token) => token.text === "Route" || token.text.startsWith("create") || token.text === "useRoutes")) gaps.add(`${source.path}: unsupported React Router syntax`);
  }
  if (!supported || candidates.length === 0) gaps.add("No supported React Router route declarations found; crawl-only discovery. File-based routing is deferred.");
  const byPattern = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    const files = byPattern.get(candidate.pattern) ?? new Set<string>();
    files.add(candidate.source);
    byPattern.set(candidate.pattern, files);
  }
  const routes: Route[] = [...byPattern].sort(([left], [right]) => left.localeCompare(right)).map(([pathPattern, files]) => {
    const sourceFiles = [...files].sort();
    const dependencies = [...new Set(sourceFiles.flatMap((source) => dependencyGraph({ source, sources })))].filter((file) => !files.has(file)).sort();
    const reasons = new Set<string>(["Shared router/manifest source or unresolved component association; conservative full-scope impact fallback required"]);
    for (const file of [...sourceFiles, ...dependencies]) for (const gap of sources.get(file)?.gaps ?? []) reasons.add(`${file}: ${gap}`);
    const dynamic = /[:*?]/.test(pathPattern);
    if (dynamic) gaps.add(`Untested dynamic pattern until a concrete URL is crawled: ${pathPattern}`);
    return {
      id: `route-${createHash("sha256").update(pathPattern).digest("hex").slice(0, 16)}`,
      pathPattern, concreteUrls: dynamic ? [] : [new URL(pathPattern, origin).href],
      sources: ["repo"], sourceFiles, dependencyFiles: dependencies,
      mapping: { status: "unknown", reason: [...reasons].join("; ") },
    };
  });
  for (const route of routes) if (route.mapping.status === "unknown") gaps.add(`${route.pathPattern}: ${route.mapping.reason}`);
  return RouteMapSchema.parse({ runId, routes, discoveryLimits: { maxPages: 50, maxDepth: 3, pagesVisited: 0, truncated: false }, unsupportedRouterDetails: [...gaps].sort() });
}
