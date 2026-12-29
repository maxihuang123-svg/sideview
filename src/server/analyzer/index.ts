import fs from "node:fs";
import path from "node:path";
import type { BlueprintEdge, DataModelEntity, NodeKind, RetryHint } from "../../shared/types.js";
import type { FileChangeEvent } from "../watcher.js";
import { scanProjectFiles, shouldIgnoreRelativePath } from "../watcher.js";
import { projectPath } from "../projectPaths.js";
import {
  analyzeTypeScriptFile,
  type ExtractedEntity,
  type ExtractedLink,
  type FileAnalysisResult,
} from "./tsAnalyzer.js";
import { analyzeGenericFile } from "./genericAnalyzer.js";
import { isNoiseFolder, isNoisePath } from "./noise.js";

const JS_TS_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]);
const GENERIC_EXTENSIONS = new Set([
  ".prisma",
  ".sql",
  ".graphql",
  ".gql",
  ".css",
  ".scss",
  ".sass",
  ".html",
  ".py",
  ".go",
  ".rs",
  ".swift",
  ".kt",
]);

export interface RepoGraphSnapshot {
  nodes: Map<string, RepoNodeRecord>;
  edges: BlueprintEdge[];
  entities: DataModelEntity[];
  discoveredRoutes: string[];
  parseErrorFiles: Set<string>;
  recentChangedFiles: Array<{ filePath: string; timestamp: number; kind: string }>;
}

export interface RepoNodeRecord {
  id: string;
  kind: NodeKind;
  technicalName: string;
  filePath: string;
  line?: number;
  routePath?: string;
  evidence: "detected" | "inferred" | "observed";
  hints: string[];
  lastChangedAt: number;
  changeCount: number;
  hasParseError: boolean;
  gitStatus?: "added" | "modified" | "clean";
}

interface PathAliasRule {
  prefix: string;
  targets: string[];
}

interface WorkspaceConfig {
  packageEntries: Map<string, string>; // packageName -> relative entry file
  packageRoots: Map<string, string>;   // packageName -> relative dir
  scopedAliases: Array<{ scopeDir: string; rules: PathAliasRule[] }>;
  goModuleName: string | null;
}

function stripJsonComments(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/,\s*([}\]])/g, "$1");
}

function parseTsconfigPathsAt(rootDir: string, relDir: string): { rules: PathAliasRule[]; references: string[] } {
  const rules: PathAliasRule[] = [];
  const references: string[] = [];
  for (const cfgName of ["tsconfig.json", "jsconfig.json"]) {
    const cfgPath = projectPath(rootDir, path.join(relDir, cfgName));
    if (!cfgPath) continue;
    try {
      const parsed = JSON.parse(stripJsonComments(fs.readFileSync(cfgPath, "utf8"))) as {
        compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
        references?: Array<{ path?: string }>;
      };
      const baseUrl = parsed.compilerOptions?.baseUrl ?? ".";
      const paths = parsed.compilerOptions?.paths ?? {};
      for (const [pattern, targets] of Object.entries(paths)) {
        if (!Array.isArray(targets) || !pattern.endsWith("*")) continue;
        const prefix = pattern.slice(0, -1);
        const mappedTargets = targets
          .filter((t) => typeof t === "string")
          .map((t) => path.posix.normalize(path.posix.join(relDir || ".", baseUrl, t.replace(/\*$/, ""))));
        if (mappedTargets.length > 0) {
          rules.push({ prefix, targets: mappedTargets });
        }
      }
      if (Array.isArray(parsed.references)) {
        for (const ref of parsed.references) {
          if (typeof ref.path === "string" && ref.path.trim()) {
            references.push(path.posix.normalize(path.posix.join(relDir || ".", ref.path)));
          }
        }
      }
      break;
    } catch {
      // ignore malformed tsconfig
    }
  }
  return { rules, references };
}

function expandWorkspaceGlobs(rootDir: string, patterns: string[]): string[] {
  const dirs = new Set<string>();
  for (const rawPattern of patterns) {
    const pat = rawPattern.replace(/\\/g, "/").replace(/\/+$/, "").replace(/^\.\//, "");
    if (!pat || pat.startsWith("!")) continue;
    if (pat.endsWith("/*")) {
      const parent = pat.slice(0, -2);
      const absParent = parent ? projectPath(rootDir, parent) : rootDir;
      if (!absParent) continue;
      try {
        for (const ent of fs.readdirSync(absParent, { withFileTypes: true })) {
          if (ent.isDirectory() && !ent.name.startsWith(".")) {
            dirs.add(path.posix.join(parent, ent.name));
          }
        }
      } catch {
        // ignore
      }
    } else if (projectPath(rootDir, pat)) {
      dirs.add(pat);
    }
  }
  return Array.from(dirs);
}

function listFolders(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function readPackageManifest(dir: string): Record<string, unknown> | null {
  try {
    const file = projectPath(dir, "package.json");
    return file ? JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown> : null;
  } catch {
    return null; // missing or malformed
  }
}

/** Workspace folders from package.json (npm, Yarn, Bun) or pnpm-workspace.yaml */
function readWorkspacePatterns(dir: string): string[] {
  const field = readPackageManifest(dir)?.workspaces as string[] | { packages?: string[] } | undefined;
  const patterns = Array.isArray(field) ? field : field?.packages;
  if (Array.isArray(patterns)) return patterns.filter((p) => typeof p === "string");
  try {
    const file = projectPath(dir, "pnpm-workspace.yaml");
    if (!file) return [];
    const yaml = fs.readFileSync(file, "utf8");
    const list = yaml.match(/^packages:\s*\n((?:[ \t]*(?:-.*|#.*)?\n?)*)/m)?.[1] ?? "";
    return Array.from(list.matchAll(/^\s*-\s*["']?([^"'#\s]+)/gm), (m) => m[1]);
  } catch {
    return [];
  }
}

function resolvePackageEntry(rootDir: string, pkgDir: string, pkgJson: Record<string, unknown>): string {
  const exportsField = pkgJson.exports;
  if (typeof exportsField === "string") {
    return path.posix.normalize(path.posix.join(pkgDir, exportsField));
  }
  if (exportsField && typeof exportsField === "object") {
    const dot = (exportsField as Record<string, unknown>)["."];
    if (typeof dot === "string") {
      return path.posix.normalize(path.posix.join(pkgDir, dot));
    }
    if (dot && typeof dot === "object") {
      const imp = (dot as Record<string, unknown>).import ?? (dot as Record<string, unknown>).default;
      if (typeof imp === "string") {
        return path.posix.normalize(path.posix.join(pkgDir, imp));
      }
    }
  }
  if (typeof pkgJson.main === "string") {
    const candidate = path.posix.normalize(path.posix.join(pkgDir, pkgJson.main));
    if (projectPath(rootDir, candidate)) return candidate;
  }
  for (const fallback of ["src/index.ts", "src/index.tsx", "src/index.js", "index.ts", "index.js"]) {
    const candidate = path.posix.join(pkgDir, fallback);
    if (projectPath(rootDir, candidate)) return candidate;
  }
  return path.posix.join(pkgDir, "src/index.ts");
}

function loadWorkspaceConfig(rootDir: string): WorkspaceConfig {
  const packageEntries = new Map<string, string>();
  const packageRoots = new Map<string, string>();
  const scopedAliases: Array<{ scopeDir: string; rules: PathAliasRule[] }> = [];
  const inspectedDirs = new Set<string>([""]);

  // Load root tsconfig paths + project references
  const rootCfg = parseTsconfigPathsAt(rootDir, "");
  const rootRules = [...rootCfg.rules];
  if (!rootRules.some((r) => r.prefix === "@/")) {
    rootRules.push({ prefix: "@/", targets: ["src/", "./"] });
  }
  if (!rootRules.some((r) => r.prefix === "~/")) {
    rootRules.push({ prefix: "~/", targets: ["src/", "./"] });
  }

  for (const refPath of rootCfg.references) {
    const cleanRef = refPath.replace(/\/tsconfig\.json$/, "");
    inspectedDirs.add(cleanRef === "." ? "" : cleanRef);
  }

  // Load workspaces (monorepo support) and the packages they contain
  const registerPackage = (dir: string) => {
    inspectedDirs.add(dir);
    const pkgJson = readPackageManifest(path.join(rootDir, dir));
    if (typeof pkgJson?.name === "string" && pkgJson.name.trim()) {
      packageRoots.set(pkgJson.name, dir);
      packageEntries.set(pkgJson.name, resolvePackageEntry(rootDir, dir, pkgJson));
    }
  };
  if (projectPath(rootDir, "package.json")) {
    for (const dir of expandWorkspaceGlobs(rootDir, readWorkspacePatterns(rootDir))) registerPackage(dir);
  } else {
    // Several projects side by side in one repository, each with its own package.json
    for (const project of listFolders(rootDir).filter((name) => !isNoiseFolder(name, true))) {
      if (!projectPath(rootDir, path.join(project, "package.json"))) continue;
      registerPackage(project);
      const patterns = readWorkspacePatterns(path.join(rootDir, project));
      for (const dir of expandWorkspaceGlobs(rootDir, patterns.map((p) => path.posix.join(project, p)))) {
        registerPackage(dir);
      }
    }
  }

  // Load per-workspace tsconfig paths so @/ in apps/web resolves to apps/web/src/
  for (const dir of inspectedDirs) {
    if (!dir) continue;
    const wsCfg = parseTsconfigPathsAt(rootDir, dir);
    const rules = [...wsCfg.rules];
    if (!rules.some((r) => r.prefix === "@/")) {
      rules.push({ prefix: "@/", targets: [path.posix.join(dir, "src/"), dir] });
    }
    if (!rules.some((r) => r.prefix === "~/")) {
      rules.push({ prefix: "~/", targets: [path.posix.join(dir, "src/"), dir] });
    }
    scopedAliases.push({ scopeDir: dir, rules });
  }
  // Sort longest scope first so nested workspaces win over parents
  scopedAliases.sort((a, b) => b.scopeDir.length - a.scopeDir.length);
  scopedAliases.push({ scopeDir: "", rules: rootRules });

  // Read go.mod module name for cross-package Go resolution
  let goModuleName: string | null = null;
  const goModPath = projectPath(rootDir, "go.mod");
  if (goModPath) {
    try {
      const raw = fs.readFileSync(goModPath, "utf8");
      const m = raw.match(/^\s*module\s+([^\s]+)/m);
      if (m) goModuleName = m[1].trim();
    } catch {
      // ignore
    }
  }

  return { packageEntries, packageRoots, scopedAliases, goModuleName };
}

function isWorkspaceConfigFile(filePath: string): boolean {
  return /(?:^|\/)(?:tsconfig\.json|jsconfig\.json|package\.json|go\.mod)$/.test(filePath);
}

function isAnalyzable(filePath: string): boolean {
  if (shouldIgnoreRelativePath(filePath) || isNoisePath(filePath)) return false;
  const ext = path.extname(filePath).toLowerCase();
  if (JS_TS_EXTENSIONS.has(ext)) {
    const lower = filePath.toLowerCase();
    const base = path.basename(lower);
    if (
      lower.includes(".test.") ||
      lower.includes(".spec.") ||
      lower.endsWith(".d.ts") ||
      base === "types.ts" ||
      base === "constants.ts" ||
      base === "main.tsx" ||
      base === "main.ts"
    ) {
      return false;
    }
    return true;
  }
  return GENERIC_EXTENSIONS.has(ext);
}

function singularize(word: string): string {
  const w = word.toLowerCase();
  if (w.endsWith("ies") && w.length > 4) return w.slice(0, -3) + "y";
  if (w.endsWith("ses") && w.length > 4) return w.slice(0, -2);
  if (w.endsWith("s") && w.length > 3 && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

function friendlyEntityTitle(name: string): string {
  const words = name
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim();
  return words
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

function sharedFolders(a: string, b: string): number {
  const [left, right] = [a, b].map((file) => file.split("/").slice(0, -1));
  let depth = 0;
  while (depth < left.length && left[depth] === right[depth]) depth += 1;
  return depth;
}

/** For calls that build the function name at runtime: the file that offers most of the database functions. */
function mainRpcProvider(providers: Map<string, string[]>): string[] {
  const offered = new Map<string, number>();
  for (const [key, nodeIds] of providers) {
    if (key.startsWith("rpc:")) for (const id of nodeIds) offered.set(id, (offered.get(id) ?? 0) + 1);
  }
  const [main] = Array.from(offered).sort((a, b) => b[1] - a[1]);
  return main ? [main[0]] : [];
}

export class RepoAnalyzer {
  private readonly rootDir: string;
  private workspace: WorkspaceConfig;
  private fileResults = new Map<string, FileAnalysisResult>();
  private fileMeta = new Map<string, { lastChangedAt: number; changeCount: number }>();
  private editHistory = new Map<string, Array<{ ts: number; parseError: boolean }>>();
  private parseErrorFiles = new Set<string>();
  private recentChangedFiles: Array<{ filePath: string; timestamp: number; kind: string }> = [];
  private gitDirtyFiles = new Map<string, "added" | "modified">();

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    this.workspace = loadWorkspaceConfig(this.rootDir);
  }

  setGitDirtyFiles(dirtyFiles: Map<string, "added" | "modified">): void {
    this.gitDirtyFiles = dirtyFiles;
    // Work from before Sideview started counts as changed, but keeps its real date: a file left
    // uncommitted since last week must not look as if the agent were editing it right now
    for (const rel of dirtyFiles.keys()) {
      const meta = this.fileMeta.get(rel);
      if (meta && meta.changeCount === 0) this.fileMeta.set(rel, { ...meta, changeCount: 1 });
    }
  }

  getRetryHint(now = Date.now()): RetryHint | null {
    const TWO_MIN = 2 * 60 * 1000;
    const NINETY_SEC = 90 * 1000;
    let worst: { filePath: string; count: number; errors: number } | null = null;

    for (const [filePath, events] of this.editHistory.entries()) {
      const recent = events.filter((e) => now - e.ts <= TWO_MIN);
      if (recent.length === 0) continue;
      const errors = recent.filter((e) => e.parseError).length;
      const rapid = recent.filter((e) => now - e.ts <= NINETY_SEC).length;

      if ((recent.length >= 5 && errors >= 2) || rapid >= 7) {
        if (!worst || recent.length > worst.count) {
          worst = { filePath, count: recent.length, errors };
        }
      }
    }

    if (!worst) return null;
    const baseName = path.basename(worst.filePath, path.extname(worst.filePath));
    const friendly = friendlyEntityTitle(baseName) || baseName;
    return {
      filePath: worst.filePath,
      nodeLabel: friendly,
      count: worst.count,
      message:
        worst.errors >= 2
          ? `Refining ${friendly} (${worst.count} rapid edits)`
          : `Iterating heavily on ${friendly} (${worst.count} saves)`,
    };
  }

  indexAll(): RepoGraphSnapshot {
    this.fileResults.clear();
    this.parseErrorFiles.clear();
    this.workspace = loadWorkspaceConfig(this.rootDir);
    const files = scanProjectFiles(this.rootDir);
    for (const rel of files) {
      if (!isAnalyzable(rel)) continue;
      this.analyzeOne(rel, 0, false);
    }
    return this.buildSnapshot();
  }

  applyBatch(events: FileChangeEvent[]): RepoGraphSnapshot {
    // Config first, in every workspace folder, so files saved in the same batch already resolve against it
    if (events.some((ev) => isWorkspaceConfigFile(ev.relativePath))) this.reloadWorkspace();

    for (const ev of events) {
      const rel = ev.relativePath;
      if (isWorkspaceConfigFile(rel)) continue;
      if (ev.kind === "delete") {
        this.fileResults.delete(rel);
        this.parseErrorFiles.delete(rel);
        if (isAnalyzable(rel)) this.recordChange(rel, ev.timestamp, "delete");
        continue;
      }
      if (!isAnalyzable(rel)) continue;

      const parseErr = this.analyzeOne(rel, ev.timestamp, true);
      this.recordChange(rel, ev.timestamp, ev.kind);
      this.recordEditHistory(rel, ev.timestamp, parseErr);
    }
    return this.buildSnapshot();
  }

  private reloadWorkspace(): void {
    const known = this.workspace.packageEntries;
    this.workspace = loadWorkspaceConfig(this.rootDir);
    const added = Array.from(this.workspace.packageEntries.keys()).filter((name) => !known.has(name));
    if (added.length === 0) return;

    // Imports of a package that did not exist yet were skipped as third-party code
    for (const [rel, result] of Array.from(this.fileResults.entries())) {
      if (result.imports.some((imp) => added.some((name) => imp === name || imp.startsWith(name + "/")))) {
        this.analyzeOne(rel, 0, false);
      }
    }
  }

  private recordEditHistory(filePath: string, ts: number, parseError: boolean): void {
    const cutoff = ts - 3 * 60 * 1000;
    const list = (this.editHistory.get(filePath) ?? []).filter((e) => e.ts >= cutoff);
    list.push({ ts, parseError });
    this.editHistory.set(filePath, list.slice(-20));
  }

  private recordChange(filePath: string, timestamp: number, kind: string): void {
    this.recentChangedFiles = [
      { filePath, timestamp, kind },
      ...this.recentChangedFiles.filter((r) => r.filePath !== filePath),
    ].slice(0, 30);
  }

  private analyzeOne(relPath: string, timestamp: number, trackChange: boolean): boolean {
    const absPath = projectPath(this.rootDir, relPath);
    if (!absPath) return false;
    let source: string;
    try {
      const stat = fs.statSync(absPath);
      if (!stat.isFile() || stat.size > 512 * 1024) return false;
      source = fs.readFileSync(absPath, "utf8");
    } catch {
      return false;
    }

    const ext = path.extname(relPath).toLowerCase();
    const wsNames = new Set(this.workspace.packageEntries.keys());
    const result = JS_TS_EXTENSIONS.has(ext)
      ? analyzeTypeScriptFile(relPath, source, wsNames)
      : analyzeGenericFile(relPath, source);

    if (trackChange) {
      const prevMeta = this.fileMeta.get(relPath);
      this.fileMeta.set(relPath, {
        lastChangedAt: timestamp,
        changeCount: (prevMeta?.changeCount ?? 0) + 1,
      });
    } else if (!this.fileMeta.has(relPath)) {
      let mtime = 0;
      try {
        mtime = fs.statSync(absPath).mtimeMs;
      } catch {
        mtime = 0;
      }
      this.fileMeta.set(relPath, { lastChangedAt: mtime, changeCount: 0 });
    }

    if (result.parseError) {
      this.parseErrorFiles.add(relPath);
      return true;
    }

    this.parseErrorFiles.delete(relPath);
    this.fileResults.set(relPath, result);
    return false;
  }

  private tryResolveCandidateBase(candidate: string): string | null {
    const clean = path.posix.normalize(candidate).replace(/^\.\//, "");
    const stripped = clean.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
    const attempts = [
      clean,
      stripped + ".ts",
      stripped + ".tsx",
      stripped + ".js",
      stripped + ".jsx",
      stripped + ".mts",
      stripped + ".mjs",
      stripped + ".cts",
      stripped + ".cjs",
      clean + ".ts",
      clean + ".tsx",
      clean + ".js",
      clean + ".jsx",
      path.posix.join(stripped, "index.ts"),
      path.posix.join(stripped, "index.tsx"),
      path.posix.join(stripped, "index.js"),
      path.posix.join(stripped, "index.jsx"),
    ];
    for (const attempt of attempts) {
      if (this.fileResults.has(attempt)) return attempt;
    }
    return null;
  }

  private resolvePythonImport(fromFile: string, rawSpec: string): string[] {
    const mod = rawSpec.slice(3); // strip "py:"
    const dotsMatch = mod.match(/^(\.+)(.*)$/);
    const candidates: string[] = [];
    if (dotsMatch) {
      const level = dotsMatch[1].length;
      const rest = dotsMatch[2].replace(/\./g, "/");
      let baseDir = path.posix.dirname(fromFile);
      for (let i = 1; i < level; i++) {
        baseDir = path.posix.dirname(baseDir);
      }
      const joined = rest ? path.posix.join(baseDir, rest) : baseDir;
      candidates.push(joined + ".py", path.posix.join(joined, "__init__.py"));
    } else {
      const rel = mod.replace(/\./g, "/");
      candidates.push(rel + ".py", path.posix.join(rel, "__init__.py"));
    }
    return candidates.filter((c) => this.fileResults.has(path.posix.normalize(c).replace(/^\.\//, "")));
  }

  private resolveGoImport(rawSpec: string): string[] {
    const imp = rawSpec.slice(3); // strip "go:"
    const modName = this.workspace.goModuleName;
    if (!modName || !imp.startsWith(modName)) return [];
    const subDir = imp.slice(modName.length).replace(/^\/+/, "");
    const prefix = subDir ? subDir + "/" : "";
    const hits: string[] = [];
    for (const f of this.fileResults.keys()) {
      if (!f.endsWith(".go")) continue;
      const dir = path.posix.dirname(f);
      if (dir === subDir || (prefix && f.startsWith(prefix) && path.posix.dirname(f) === subDir)) {
        hits.push(f);
      }
    }
    return hits.slice(0, 3);
  }

  private resolveRustImport(fromFile: string, rawSpec: string): string[] {
    const fromDir = path.posix.dirname(fromFile);
    if (rawSpec.startsWith("rs:mod:")) {
      const modName = rawSpec.slice(7);
      const candidates = [
        path.posix.join(fromDir, `${modName}.rs`),
        path.posix.join(fromDir, modName, "mod.rs"),
      ];
      return candidates.filter((c) => this.fileResults.has(path.posix.normalize(c).replace(/^\.\//, "")));
    }
    if (rawSpec.startsWith("rs:crate:")) {
      const parts = rawSpec.slice(9).split("::");
      const candidates: string[] = [];
      for (let len = parts.length; len >= 1; len--) {
        const sub = parts.slice(0, len).join("/");
        candidates.push(`src/${sub}.rs`, `src/${sub}/mod.rs`);
      }
      return candidates.filter((c) => this.fileResults.has(c)).slice(0, 1);
    }
    return [];
  }

  private resolveImportSpecifier(fromFile: string, rawSpecifier: string): string[] {
    if (rawSpecifier.startsWith("py:")) return this.resolvePythonImport(fromFile, rawSpecifier);
    if (rawSpecifier.startsWith("go:")) return this.resolveGoImport(rawSpecifier);
    if (rawSpecifier.startsWith("rs:")) return this.resolveRustImport(fromFile, rawSpecifier);
    // Apps without a bundler add a version to force a reload: import "./store.js?v=4"
    const specifier = rawSpecifier.replace(/(\.\w+)[?#].*$/, "$1");

    // <script src="/app.js"> starts at the folder the web server publishes
    if (specifier.startsWith("/")) {
      const folders = [path.posix.dirname(fromFile), "", "public", "static"];
      for (const folder of folders) {
        const hit = this.tryResolveCandidateBase(path.posix.join(folder, specifier.slice(1)));
        if (hit) return [hit];
      }
      return [];
    }

    if (specifier.startsWith(".")) {
      const fromDir = path.dirname(fromFile);
      const hit = this.tryResolveCandidateBase(path.posix.join(fromDir, specifier));
      return hit ? [hit] : [];
    }

    // Monorepo workspace package imports (`@acme/db` or `@acme/db/schema`)
    for (const [pkgName, entryFile] of this.workspace.packageEntries.entries()) {
      const pkgRoot = this.workspace.packageRoots.get(pkgName) ?? "";
      if (specifier === pkgName) {
        // Packages often publish from a build folder, which is not indexed; their source entry stands in
        const hit =
          this.tryResolveCandidateBase(entryFile) ??
          this.tryResolveCandidateBase(path.posix.join(pkgRoot, "src/index")) ??
          this.tryResolveCandidateBase(path.posix.join(pkgRoot, "index"));
        return hit ? [hit] : [];
      }
      if (specifier.startsWith(pkgName + "/")) {
        const rest = specifier.slice(pkgName.length + 1);
        const hit =
          this.tryResolveCandidateBase(path.posix.join(pkgRoot, "src", rest)) ??
          this.tryResolveCandidateBase(path.posix.join(pkgRoot, rest));
        return hit ? [hit] : [];
      }
    }

    // Per-workspace tsconfig aliases (longest matching scopeDir first)
    for (const scoped of this.workspace.scopedAliases) {
      if (scoped.scopeDir && !fromFile.startsWith(scoped.scopeDir + "/")) continue;
      for (const rule of scoped.rules) {
        if (specifier.startsWith(rule.prefix)) {
          const rest = specifier.slice(rule.prefix.length);
          for (const targetBase of rule.targets) {
            const hit = this.tryResolveCandidateBase(path.posix.join(targetBase, rest));
            if (hit) return [hit];
          }
        }
      }
    }
    return [];
  }

  /** Swift and Kotlin files that mention a type declared in another file of the same language. */
  private linkNativeTypes(link: (fromFile: string, toFile: string, evidence: "detected" | "inferred") => void): void {
    const declaredIn = new Map<string, string[]>();
    const typeKey = (file: string, type: string) => `${path.extname(file)}:${type}`;
    for (const [file, result] of this.fileResults) {
      for (const type of result.declaredTypes ?? []) {
        const key = typeKey(file, type);
        declaredIn.set(key, [...(declaredIn.get(key) ?? []), file]);
      }
    }
    if (declaredIn.size === 0) return;

    for (const [file, result] of this.fileResults) {
      for (const type of result.referencedTypes ?? []) {
        const files = declaredIn.get(typeKey(file, type));
        if (!files) continue;
        // App and widget may each declare a "Theme"; the closest one is the likely match, not a certain one
        const closest = files.reduce((best, f) => (sharedFolders(file, f) > sharedFolders(file, best) ? f : best));
        link(file, closest, files.length === 1 ? "detected" : "inferred");
      }
    }
  }

  buildSnapshot(): RepoGraphSnapshot {
    const nodes = new Map<string, RepoNodeRecord>();
    const fileToNodeIds = new Map<string, string[]>();
    const routeToApiIds = new Map<string, string[]>();
    const modelToDbId = new Map<string, string>();
    const discoveredRoutes = new Set<string>();
    const allLinks: Array<{ filePath: string; link: ExtractedLink }> = [];
    const rawEntities: ExtractedEntity[] = [];
    const providers = new Map<string, string[]>();

    for (const [filePath, result] of this.fileResults.entries()) {
      const meta = this.fileMeta.get(filePath) ?? { lastChangedAt: 0, changeCount: 0 };
      const hasParseError = this.parseErrorFiles.has(filePath);
      const gitStatus = this.gitDirtyFiles.get(filePath) ?? "clean";
      for (const r of result.discoveredRoutes) discoveredRoutes.add(r);
      for (const ent of result.entities) rawEntities.push(ent);

      const ids: string[] = [];
      for (const n of result.nodes) {
        ids.push(n.id);
        nodes.set(n.id, {
          id: n.id,
          kind: n.kind,
          technicalName: n.technicalName,
          filePath: n.filePath,
          line: n.line,
          routePath: n.routePath,
          evidence: n.evidence,
          hints: n.hints,
          lastChangedAt: meta.lastChangedAt,
          changeCount: meta.changeCount,
          hasParseError,
          gitStatus,
        });

        if (n.kind === "api" && n.routePath) {
          const key = n.routePath.replace(/\/+$/, "") || "/";
          const list = routeToApiIds.get(key) ?? [];
          list.push(n.id);
          routeToApiIds.set(key, list);
        }
        if (n.kind === "db") {
          modelToDbId.set(n.technicalName.toLowerCase(), n.id);
          modelToDbId.set(singularize(n.technicalName), n.id);
        }
      }
      fileToNodeIds.set(filePath, ids);

      for (const link of result.links) {
        allLinks.push({ filePath, link });
      }
      for (const { key, nodeId } of result.provides ?? []) {
        // Migrations redefine the same database function again and again; only the latest one counts
        const known = key.startsWith("rpc:") ? undefined : providers.get(key);
        providers.set(key, known ? [...known, nodeId] : [nodeId]);
      }
    }

    const edgeMap = new Map<string, BlueprintEdge>();
    const addEdge = (from: string, to: string, evidence: "detected" | "inferred" | "observed", label?: string) => {
      if (from === to || !nodes.has(from) || !nodes.has(to)) return;
      const id = `${from}->${to}`;
      if (!edgeMap.has(id)) {
        edgeMap.set(id, { id, from, to, label, evidence, active: false });
      }
    };

    for (const { filePath, link } of allLinks) {
      if (link.targetSpecifier) {
        const targetFiles = this.resolveImportSpecifier(filePath, link.targetSpecifier);
        for (const targetFile of targetFiles) {
          const targetIds = fileToNodeIds.get(targetFile) ?? [];
          for (const targetId of targetIds) {
            addEdge(link.fromNodeId, targetId, link.evidence, link.label);
          }
        }
      }

      if (link.targetRoute) {
        const normalized = link.targetRoute.replace(/\/+$/, "") || "/";
        const exact = routeToApiIds.get(normalized);
        if (exact) {
          for (const apiId of exact) {
            addEdge(link.fromNodeId, apiId, link.evidence, link.label ?? "calls");
          }
        } else {
          for (const [routeKey, apiIds] of routeToApiIds.entries()) {
            const pattern = routeKey
              .replace(/:[^/]+/g, "[^/]+")
              .replace(/\[[^\]]+\]/g, "[^/]+")
              // "/api/files/*" covers everything below it; a bare "/*" is middleware and would match any call
              .replace(/(?<=.)\/\*$/, "/.+");
            if (new RegExp(`^${pattern}$`).test(normalized)) {
              for (const apiId of apiIds) {
                addEdge(link.fromNodeId, apiId, "inferred", link.label ?? "calls");
              }
            }
          }
        }
      }

      if (link.targetKey) {
        const targets = link.targetKey === "rpc:*" ? mainRpcProvider(providers) : providers.get(link.targetKey);
        for (const target of targets ?? []) addEdge(link.fromNodeId, target, link.evidence, link.label);
      }

      if (link.targetModel) {
        const targetDb =
          modelToDbId.get(link.targetModel) ?? modelToDbId.get(singularize(link.targetModel));
        if (targetDb) {
          addEdge(link.fromNodeId, targetDb, link.evidence, link.label ?? "queries");
        }
      }
    }

    this.linkNativeTypes((fromFile, toFile, evidence) => {
      const [from] = fileToNodeIds.get(fromFile) ?? [];
      const [to] = fileToNodeIds.get(toFile) ?? [];
      if (from && to) addEdge(from, to, evidence);
    });

    const now = Date.now();
    const entityMap = new Map<string, DataModelEntity>();
    for (const ent of rawEntities) {
      const meta = this.fileMeta.get(ent.filePath);
      const recentlyChanged = Boolean(
        meta && meta.changeCount > 0 && now - meta.lastChangedAt < 5 * 60 * 1000
      );
      entityMap.set(ent.id, {
        id: ent.id,
        name: ent.name,
        friendlyName: friendlyEntityTitle(ent.name),
        filePath: ent.filePath,
        fields: ent.fields,
        relations: ent.relations,
        recentlyChanged,
      });
    }

    return {
      nodes,
      edges: Array.from(edgeMap.values()),
      entities: Array.from(entityMap.values()),
      discoveredRoutes: Array.from(discoveredRoutes).sort(),
      parseErrorFiles: new Set(this.parseErrorFiles),
      recentChangedFiles: [...this.recentChangedFiles],
    };
  }
}
