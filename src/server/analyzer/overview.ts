import path from "node:path";
import type { BlueprintEdge, NodeKind } from "../../shared/types.js";
import { countOf, joinWords, splitWords, titleCase } from "../naming.js";
import type { ProjectMetadata } from "../observers/projectMetadata.js";
import type { RepoGraphSnapshot, RepoNodeRecord } from "./index.js";
import { RECENT_EDIT_MS, type SlicedGraph } from "./slicer.js";

/**
 * The bird's-eye view of a project: every source file sorted into two to five areas with plain names.
 * Areas come only from the folders, the kinds of files and the links found in the project itself.
 */

type Layer = "ui" | "api" | "logic" | "db";

export interface OverviewArea extends RepoNodeRecord {
  label: string;
  subtitle: string;
  memberFiles: string[];
  memberCount: number;
  memberNodeIds: string[];
}

export interface OverviewEdge extends BlueprintEdge {
  memberEdgeIds: string[];
}

export interface ProjectOverview {
  areas: OverviewArea[];
  edges: OverviewEdge[];
  fileCount: number;
  /** One honest line about the whole project: its own description, or what the drawing shows. */
  caption: string;
}

interface SourceFile {
  path: string;
  folders: string[];
  layer: Layer;
  platform: string | null;
  nodes: RepoNodeRecord[];
  neighbors: Set<string>;
}

interface Area {
  /** Folder the area stands for; "" is the project itself. */
  dir: string;
  files: SourceFile[];
  /** Set when a flat folder was split by the role of its files, or around its main files. */
  layer?: Layer;
  hub?: SourceFile;
  platform?: string;
  /** Original folders of areas that were joined, so the title can mention them. */
  parts?: Area[];
}

/** Non-native files inside a mostly native folder, with the app they sit closest to. */
interface Helpers {
  file: SourceFile;
  nearest: Area;
}

const MIN_AREAS = 3;
const MAX_AREAS = 5;
const MAX_MEMBER_FILES = 20;
const MAX_OPENED = 12;
const MAX_FILES_PER_HUB_SPLIT = 40;
export const MAX_TITLE_LENGTH = 22;
const MAX_TOPICS_LENGTH = 58;
const MAX_TOPICS = 4;
const LAYERS: Layer[] = ["ui", "api", "logic", "db"];

/** Folders that only hold other folders worth showing. */
const CONTAINER_FOLDERS = new Set([
  "src", "source", "sources", "apps", "packages", "crates", "cmd", "internal", "pkg", "libs", "projects", "workspaces",
]);

const PLATFORM_TITLES = new Map([["ios", "iOS App"], ["android", "Android App"], ["macos", "Mac App"]]);

const FOLDER_TITLES = new Map(Object.entries({
  client: "Interface", frontend: "Interface", ui: "Interface", components: "Components", pages: "Pages",
  screens: "Screens", views: "Screens", server: "Server", backend: "Backend", api: "API", routes: "Routes",
  routers: "API Routes", handlers: "API Handlers", controllers: "API Handlers", endpoints: "API",
  lib: "Shared Code", libs: "Shared Code", utils: "Helpers", util: "Helpers", helpers: "Helpers", common: "Shared Code",
  shared: "Shared Code", core: "Core", hooks: "Hooks", services: "Services", db: "Database", database: "Database",
  prisma: "Database", drizzle: "Database", migrations: "Database", sql: "Database", schema: "Database",
  models: "Data Models", entities: "Data Models", store: "Saved Data", stores: "App State", state: "App State",
  storage: "Saved Data", web: "Web App", mobile: "Mobile App", desktop: "Desktop App", admin: "Admin App",
  website: "Website", site: "Website", landing: "Landing Page", functions: "Cloud Functions", jobs: "Background Jobs",
  workers: "Background Jobs", cmd: "Command Line", cli: "Command Line", bin: "Command Line", domain: "Domain Rules",
  middleware: "Middleware", auth: "Sign-in", styles: "Styling", types: "Types", config: "Settings",
}));

const LAYER_TITLES: Record<Layer, string> = { ui: "App Screens", api: "API", logic: "App Logic", db: "Saved Data" };
const JOINED_TITLES: Record<Layer, string> = {
  ui: "Screens & Components",
  api: "API & Services",
  logic: "Shared Code",
  db: "Data & Storage",
};

const INTERFACE_FOLDERS = new Set([
  "client", "frontend", "ui", "web", "www", "website", "site", "landing", "app", "components", "pages", "screens",
  "views", "mobile", "desktop", "admin",
]);
const DATA_FOLDERS = new Set(["db", "database", "prisma", "drizzle", "supabase", "migrations", "sql"]);

/** Folder names that say how a project is built rather than what it does. */
const BUILD_FOLDERS = new Set([
  "src", "source", "sources", "app", "apps", "lib", "libs", "main", "java", "kotlin", "swift", "com", "org", "net", "io",
  "de", "native", "ios", "android", "apple", "macos", "packages", "crates", "cmd", "internal", "pkg", "ui", "server",
  "client", "api", "bin", "js", "ts", "local", "debug", "release", "utils", "util", "helpers", "shared", "common", "types",
  "public", "static", "assets", "components", "index", "core", "functions", "routes", "handlers", "integration",
]);

/** File names that only make sense together with their folder. */
const GENERIC_FILES = new Set([
  "index", "main", "mod", "lib", "page", "route", "layout", "init", "app", "server", "client", "types", "utils", "util",
  "helpers", "constants", "config", "settings", "common", "shared", "styles", "globals", "global", "style", "middleware",
  "setup", "on request", "handler", "urls", "views", "models", "model", "schema", "schemas", "entities", "tables",
]);

/** Next.js files that wrap or replace a page instead of being one. */
const PAGE_WRAPPER = /^(?:layout|loading|error|template|not found)$/;

/** "Settings Sheet" and "Data View" are clearer without the last word when listed among other parts. */
const PART_SUFFIX = /\s(?:View|Sheet|Panel|Dialog|Modal|Screen|Page|Component|Module|Manager|Provider|Helper|Utils?)$/i;

function rootPrefix(dir: string): string {
  return dir ? `${dir}/` : "";
}

function isInside(file: SourceFile, dir: string): boolean {
  return file.path.startsWith(rootPrefix(dir));
}

function lastFolder(dir: string): string {
  return dir.split("/").pop()!.toLowerCase();
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Most connected first; the path settles ties so the drawing never jumps around. */
function byImportance(a: SourceFile, b: SourceFile): number {
  return b.neighbors.size - a.neighbors.size || comparePaths(a.path, b.path);
}

/** False for helper files that were filed under an area although they live in another folder. */
function isAtHome(area: Area, filePath: string): boolean {
  return Boolean(area.platform) || filePath.startsWith(rootPrefix(area.dir));
}

/** The files that show best what an area is about come first. */
function rankMembers(area: Area, layer: Layer): SourceFile[] {
  const suitability = (file: SourceFile) => {
    const onlyReexports = /(?:^|\/)index\.[cm]?[jt]s$/.test(file.path) && !/^[A-Z]/.test(file.nodes[0].technicalName);
    return (isAtHome(area, file.path) ? 4 : 0) + (file.layer === layer ? 2 : 0) + (onlyReexports ? 0 : 1);
  };
  return [...area.files].sort((a, b) => suitability(b) - suitability(a) || byImportance(a, b));
}

/** Topics come from the whole area, only files that live elsewhere wait at the end. */
function topicOrder(area: Area): SourceFile[] {
  return [...area.files].sort(
    (a, b) => Number(isAtHome(area, b.path)) - Number(isAtHome(area, a.path)) || byImportance(a, b)
  );
}

function layerOf(nodes: RepoNodeRecord[]): Layer {
  const has = (...kinds: NodeKind[]) => nodes.some((n) => kinds.includes(n.kind));
  return has("api") ? "api" : has("ui", "style") ? "ui" : has("db") ? "db" : "logic";
}

function collectFiles(snapshot: RepoGraphSnapshot): SourceFile[] {
  const files = new Map<string, SourceFile>();
  for (const node of snapshot.nodes.values()) {
    let file = files.get(node.filePath);
    if (!file) {
      const folders = node.filePath.split("/").slice(0, -1);
      file = { path: node.filePath, folders, layer: "logic", platform: null, nodes: [], neighbors: new Set() };
      files.set(node.filePath, file);
    }
    file.nodes.push(node);
    file.platform ??= node.hints.find((h) => PLATFORM_TITLES.has(h) && /\.(?:swift|kt)$/.test(node.filePath)) ?? null;
  }
  for (const file of files.values()) file.layer = layerOf(file.nodes);
  for (const edge of snapshot.edges) {
    const from = snapshot.nodes.get(edge.from)?.filePath;
    const to = snapshot.nodes.get(edge.to)?.filePath;
    if (!from || !to || from === to) continue;
    files.get(from)!.neighbors.add(to);
    files.get(to)!.neighbors.add(from);
  }
  return [...files.values()].sort((a, b) => comparePaths(a.path, b.path));
}

// ---------------------------------------------------------------- grouping

/** Native code is told apart by platform, because iOS and Android files often share one feature folder. */
function takePlatformAreas(files: SourceFile[]): { areas: Area[]; rest: SourceFile[]; helpers: Helpers[] } {
  const areas: Area[] = [];
  for (const platform of PLATFORM_TITLES.keys()) {
    const members = files.filter((f) => f.platform === platform);
    // An app written for one platform only is better described by its own folders
    if (members.length < 3 || members.length > files.length * 0.85) continue;
    areas.push({ dir: commonFolder(members), files: members, platform });
  }
  if (areas.length === 0) return { areas, rest: files, helpers: [] };

  const taken = new Set(areas.flatMap((a) => a.files));
  const nativeShare = new Map<string, { native: number; all: number }>();
  for (const file of files) {
    const top = file.folders[0] ?? "";
    const share = nativeShare.get(top) ?? { native: 0, all: 0 };
    share.all += 1;
    if (/\.(?:swift|kt)$/.test(file.path)) share.native += 1;
    nativeShare.set(top, share);
  }

  const rest: SourceFile[] = [];
  const helpers: Helpers[] = [];
  for (const file of files) {
    if (taken.has(file)) continue;
    const top = file.folders[0] ?? "";
    const share = nativeShare.get(top)!;
    if (!top || share.native < share.all / 2) {
      rest.push(file);
      continue;
    }
    const extension = path.extname(file.path);
    const closeness = (area: Area) =>
      (area.files.some((f) => path.extname(f.path) === extension) ? 1000 : 0) +
      Math.max(...area.files.map((f) => sharedDepth(f.folders, file.folders)));
    const nearest = [...areas].sort((a, b) => closeness(b) - closeness(a) || b.files.length - a.files.length)[0];
    if (/\.(?:swift|kt)$/.test(file.path)) nearest.files.push(file);
    else helpers.push({ file, nearest });
  }
  return { areas, rest, helpers };
}

/**
 * A script kept next to native code often checks other parts of the project. It joins the area it works with,
 * so its imports are not mistaken for something the iOS or Android app does.
 */
function placeHelpers(areas: Area[], helpers: Helpers[]): void {
  const homes = new Map<string, Area>();
  for (const area of areas) for (const file of area.files) homes.set(file.path, area);
  const waiting = new Map(helpers.map((h) => [h.file.path, h]));

  while (waiting.size > 0) {
    // Scripts that import each other stay together
    const group: Helpers[] = [];
    const queue = [waiting.values().next().value!];
    waiting.delete(queue[0].file.path);
    const uses = new Map<Area, number>();
    while (queue.length > 0) {
      const helper = queue.pop()!;
      group.push(helper);
      for (const neighbor of helper.file.neighbors) {
        const linked = waiting.get(neighbor);
        if (linked) {
          waiting.delete(neighbor);
          queue.push(linked);
        }
        const home = homes.get(neighbor);
        if (home) uses.set(home, (uses.get(home) ?? 0) + 1);
      }
    }
    const favorite = [...uses.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    for (const { file, nearest } of group) (favorite ?? nearest).files.push(file);
  }
}

function sharedDepth(a: string[], b: string[]): number {
  let depth = 0;
  while (depth < a.length && depth < b.length && a[depth] === b[depth]) depth += 1;
  return depth;
}

function commonFolder(files: SourceFile[]): string {
  let shared = files[0]?.folders ?? [];
  for (const file of files) shared = shared.slice(0, sharedDepth(shared, file.folders));
  return shared.join("/");
}

/** Files grouped by the next folder below `dir`; files directly inside `dir` are returned as `loose`. */
function subfolders(area: Area): { dir: string; groups: Area[]; loose: SourceFile[] } {
  // Skip folders that lead nowhere else, such as `src/main/java/com/acme`
  const dir = area.files.some((f) => !isInside(f, area.dir)) ? area.dir : commonFolder(area.files);
  const depth = dir ? dir.split("/").length : 0;
  const groups = new Map<string, Area>();
  const loose: SourceFile[] = [];
  for (const file of area.files) {
    if (file.folders.length <= depth || !isInside(file, dir)) {
      loose.push(file);
      continue;
    }
    const child = file.folders.slice(0, depth + 1).join("/");
    const group = groups.get(child) ?? { dir: child, files: [] };
    group.files.push(file);
    groups.set(child, group);
  }
  return {
    dir,
    groups: [...groups.values()].sort((a, b) => b.files.length - a.files.length || comparePaths(a.dir, b.dir)),
    loose,
  };
}

/** Opens the project folder, plain containers like `src` or `packages`, and any folder holding nearly everything. */
function openContainers(files: SourceFile[], total: number): Area[] {
  const queue: Area[] = files.length > 0 ? [{ dir: "", files }] : [];
  const areas: Area[] = [];
  while (queue.length > 0) {
    const area = queue.shift()!;
    const { dir, groups, loose } = subfolders(area);
    const isContainer =
      area.dir === "" || CONTAINER_FOLDERS.has(lastFolder(area.dir)) || area.files.length >= total * 0.7;
    if (!isContainer || groups.length === 0 || (groups.length === 1 && loose.length === 0)) {
      areas.push(CONTAINER_FOLDERS.has(lastFolder(area.dir)) || !area.dir ? { ...area, dir } : area);
      continue;
    }
    queue.push(...groups.slice(0, MAX_OPENED));
    // A repository with hundreds of packages is summed up early, which also keeps the grouping fast
    const small = groups.slice(MAX_OPENED);
    if (small.length > 0) areas.push({ dir, files: [...loose, ...small.flatMap((g) => g.files)], parts: small });
    else if (loose.length > 0) areas.push({ dir, files: loose });
  }
  return areas;
}

/** `app/api` inside a Next.js interface answers requests, so it gets its own area. */
function separateApiFolders(areas: Area[]): Area[] {
  return areas.flatMap((area) => {
    if (area.platform || lastFolder(area.dir) === "api") return [area];
    const api = area.files.filter((f) => f.layer === "api" && f.folders.some((name) => name.toLowerCase() === "api"));
    const others = area.files.filter((f) => !api.includes(f));
    const screens = others.filter((f) => f.layer === "ui").length;
    if (api.length === 0 || screens < Math.max(1, others.length / 3)) return [area];
    const { folders } = api[0];
    const apiFolder = folders.slice(0, folders.findIndex((name) => name.toLowerCase() === "api") + 1).join("/");
    return [{ ...area, files: others }, { dir: apiFolder, files: api }];
  });
}

/** Splits one area into at most `limit` clearer ones; returns a single piece when nothing helps. */
function splitArea(area: Area, limit: number, total: number): Area[] {
  if (area.files.length < 2 || limit < 2) return [area];

  if (!area.layer && !area.hub) {
    const { dir, groups, loose } = subfolders(area);
    const smallest = total >= 20 ? 2 : 1;
    const own = groups.filter((g) => g.files.length >= smallest);
    const leftovers = () => area.files.filter((f) => !own.some((g) => g.files.includes(f)));
    while (own.length > 0 && own.length + (leftovers().length > 0 ? 1 : 0) > limit) own.pop();
    const rest = leftovers();
    if (own.length + (rest.length > 0 ? 1 : 0) >= 2) {
      return rest.length > 0 ? [{ dir: loose.length > 0 ? dir : area.dir, files: rest }, ...own] : own;
    }

    const byLayer = LAYERS.map((layer) => ({ dir, layer, files: area.files.filter((f) => f.layer === layer) }))
      .filter((piece) => piece.files.length > 0)
      .sort((a, b) => b.files.length - a.files.length);
    if (byLayer.length > 1 && byLayer.length <= limit) return byLayer;
  }

  // One file cannot stand for a large folder, unless there is nothing else to tell the project apart by
  const isWholeProject = area.files.length === total;
  return area.files.length > MAX_FILES_PER_HUB_SPLIT && !isWholeProject
    ? [area]
    : splitAroundMainFiles(area, limit, isWholeProject);
}

/** Last resort for flat folders: the most connected files each become an area, joined by the files only they use. */
function splitAroundMainFiles(area: Area, limit: number, isWholeProject: boolean): Area[] {
  const members = new Map(area.files.map((f) => [f.path, f]));
  const hubs = [...area.files].sort(byImportance);
  const followers = new Map<string, SourceFile>();
  for (const file of [...hubs].reverse()) {
    const partners = [...file.neighbors].filter((p) => members.has(p));
    if (file.neighbors.size === 1 && partners.length === 1 && !followers.has(partners[0])) {
      const isFollowed = [...followers.values()].includes(file);
      if (!isFollowed) followers.set(file.path, members.get(partners[0])!);
    }
  }
  const leaders = hubs.filter((f) => !followers.has(f.path));
  if (leaders.length < 2) {
    if (!isWholeProject) return [area];
    const others = area.files.filter((f) => f !== hubs[0]);
    return [{ ...area, hub: hubs[0], files: [hubs[0]] }, { dir: area.dir, layer: dominantLayer(area), files: others }];
  }

  const pieces = leaders.slice(0, leaders.length > limit ? limit - 1 : limit);
  const areas = pieces.map((hub): Area => ({ ...area, hub, files: [hub] }));
  const rest: SourceFile[] = [];
  for (const file of area.files) {
    if (pieces.includes(file)) continue;
    const leader = followers.get(file.path) ?? file;
    const home = areas.find((a) => a.hub === leader) ?? areas.find((a) => file.neighbors.has(a.hub!.path));
    if (home) home.files.push(file);
    else rest.push(file);
  }
  // Picking a few files out of many unrelated ones would explain nothing
  if (rest.length > area.files.length / 2 && !isWholeProject) return [area];
  if (rest.length > 0) areas.push({ dir: area.dir, layer: area.layer, files: rest });
  return areas;
}

function linkCount(a: Area, b: Area): number {
  const paths = new Set(b.files.map((f) => f.path));
  let links = 0;
  for (const file of a.files) for (const other of file.neighbors) if (paths.has(other)) links += 1;
  return links;
}

/** How naturally two areas read as one: same role, same parent folder, linked to each other, both small. */
function affinity(a: Area, b: Area, total: number): number {
  if (a.platform || b.platform) return -10;
  const kindA = dominantLayer(a);
  const kindB = dominantLayer(b);
  let score = kindA === kindB ? 3 : 0;
  if (kindA !== kindB && (kindA === "db" || kindB === "db")) score -= 2;
  const parentA = path.posix.dirname(a.dir || ".");
  const parentB = path.posix.dirname(b.dir || ".");
  const sharedParent = parentA === parentB || b.dir === parentA ? parentA : a.dir === parentB ? parentB : null;
  if (sharedParent !== null) {
    // Shared packages of a monorepo form one group, whatever they contain
    const name = lastFolder(sharedParent);
    score += name !== "src" && CONTAINER_FOLDERS.has(name) ? 2.5 : 1.5;
  }
  // A package used by several apps must not be filed under one of them, and the apps are what people look for first
  if ([parentA, parentB].some((dir) => lastFolder(dir) === "apps")) score -= 4;
  score += Math.min(2, (2 * linkCount(a, b)) / Math.min(a.files.length, b.files.length));
  return score - (6 * (a.files.length + b.files.length)) / total;
}

function joinAreas(a: Area, b: Area): Area {
  const files = [...a.files, ...b.files].sort((x, y) => comparePaths(x.path, y.path));
  const parts = [...(a.parts ?? [a]), ...(b.parts ?? [b])].sort((x, y) => y.files.length - x.files.length);
  // A clearly larger part keeps its identity; the smaller one is only filed there
  const main = parts[0].files.length >= files.length * 0.65 ? parts[0] : null;
  return { dir: main ? main.dir : commonFolder(files), files, parts };
}

function joinClosest(areas: Area[], total: number, only?: Area): Area[] {
  let best: { a: Area; b: Area; score: number } | null = null;
  for (let i = 0; i < areas.length; i++) {
    for (let j = i + 1; j < areas.length; j++) {
      const [a, b] = [areas[i], areas[j]];
      if (only && a !== only && b !== only) continue;
      const score = affinity(a, b, total);
      if (!best || score > best.score) best = { a, b, score };
    }
  }
  if (!best) return areas;
  const { a, b } = best;
  return areas.map((area) => (area === a ? joinAreas(a, b) : area)).filter((area) => area !== b);
}

function groupFiles(files: SourceFile[]): Area[] {
  const total = files.length;
  const native = takePlatformAreas(files);
  let areas = [...native.areas, ...separateApiFolders(openContainers(native.rest, total))];

  // Split until there is enough to see, then keep opening any area that still hides most of the project
  const finished = new Set<Area>();
  while (areas.length < MAX_AREAS) {
    const target = [...areas]
      .sort((a, b) => b.files.length - a.files.length)
      .find(
        (a) =>
          !finished.has(a) &&
          (areas.length < MIN_AREAS || (a.files.length >= 4 && a.files.length > total * 0.45 && !a.platform))
      );
    if (!target) break;
    const pieces = splitArea(target, MAX_AREAS - areas.length + 1, total);
    if (pieces.length < 2) finished.add(target);
    else areas = areas.flatMap((a) => (a === target ? pieces : [a]));
  }

  // A lone `index.html` or `main.ts` has nothing to say without the code it starts
  while (areas.length > MIN_AREAS) {
    const starter = areas.find(
      (a) => a.files.length === 1 && hasNoOwnName(a) && !fileTitle(a.files[0]) && !["api", "db"].includes(a.files[0].layer)
    );
    if (!starter) break;
    areas = joinClosest(areas, total, starter);
  }

  // A handful of files does not deserve a card of its own in a large project
  const tiny = Math.max(2, Math.ceil(total * 0.02));
  while (areas.length > MIN_AREAS && total > 20) {
    const small = areas.find((a) => a.files.length < tiny && !a.platform && !["api", "db"].includes(dominantLayer(a)));
    if (!small) break;
    areas = joinClosest(areas, total, small);
  }
  while (areas.length > MAX_AREAS) areas = joinClosest(areas, total);
  placeHelpers(areas, native.helpers);
  return areas;
}

// ---------------------------------------------------------------- naming

function dominantLayer(area: Area): Layer {
  if (area.layer) return area.layer;
  const counts: Record<Layer, number> = { ui: 0, api: 0, logic: 0, db: 0 };
  for (const file of area.files) counts[file.layer] += 1;
  const size = area.files.length;
  if (area.platform) return "ui";
  const name = lastFolder(area.dir);
  if (INTERFACE_FOLDERS.has(name) && counts.ui >= size * 0.2 && counts.ui >= counts.api) return "ui";
  if (DATA_FOLDERS.has(name) && counts.db > 0) return "db";
  if (counts.api >= Math.max(3, size * 0.1) && counts.api > counts.ui) return "api";
  return [...LAYERS].sort((a, b) => counts[b] - counts[a])[0];
}

/** `sleep-pledge`, "SleepPledge" and "Sleep Pledge" are the same name. */
function lettersOf(name: string): string {
  return name.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
}

function readableWords(name: string): string {
  return titleCase(splitWords(name.replace(/^\(|\)$/g, "")) || name.replace(/[^\p{L}\p{N}]+/gu, " ").trim());
}

/** Plain name of one file, or null when its name says nothing by itself (`index.ts`, `utils.py`). */
function fileTopic(file: SourceFile): string | null {
  const base = path.basename(file.path).replace(/\.[^.]+$/, "");
  const key = splitCamel(base).toLowerCase();
  const only = file.nodes.length === 1 && file.nodes[0].kind !== "api" ? file.nodes[0].technicalName : null;
  if (PAGE_WRAPPER.test(key)) return null;
  if (!GENERIC_FILES.has(key)) {
    // `live.js` holding `LiveAnruf` is better described by the longer name
    const richer = only && /^[A-Z]/.test(only) && only.toLowerCase().includes(key.replace(/\s/g, ""));
    return readableWords(richer ? only : base) || null;
  }
  if (only && !GENERIC_FILES.has(splitCamel(only).toLowerCase())) return readableWords(only) || null;
  const folder = [...file.folders].reverse().find((name) => /^[\w-]+$/.test(name));
  return folder && !BUILD_FOLDERS.has(folder.toLowerCase()) ? readableWords(folder) || null : null;
}

function fileTitle(file: SourceFile): string | null {
  const base = path.basename(file.path, path.extname(file.path));
  return FOLDER_TITLES.get(splitCamel(base).toLowerCase()) ?? fileTopic(file);
}

function splitCamel(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim();
}

/** The project folder itself and plain containers like `src` say nothing about the files directly inside. */
function hasNoOwnName(area: Area): boolean {
  return !area.dir || CONTAINER_FOLDERS.has(lastFolder(area.dir));
}

function folderTitle(area: Area, projectName: string): string {
  const layer = dominantLayer(area);
  const name = lastFolder(area.dir);
  const isProjectName = lettersOf(name) === lettersOf(projectName);
  if (!area.dir || name === "app" || CONTAINER_FOLDERS.has(name) || isProjectName) {
    return layer === "api" ? "Server" : LAYER_TITLES[layer];
  }
  if (name === "supabase") {
    return area.files.every((f) => f.layer === "db") ? "Supabase Database" : "Supabase Backend";
  }
  return FOLDER_TITLES.get(name) ?? readableWords(area.dir.split("/").pop()!);
}

function areaTitle(area: Area, all: Area[], projectName: string): string {
  if (area.platform) return PLATFORM_TITLES.get(area.platform)!;
  const main = area.hub ?? (area.files.length === 1 && (area.layer || hasNoOwnName(area)) ? area.files[0] : null);
  if (main) return fileTitle(main) ?? LAYER_TITLES[main.layer];
  if (area.layer) return LAYER_TITLES[area.layer];
  // One codebase next to its own iOS and Android folders is the shared mobile app
  const holdsPlatforms = all.some((a) => a.platform && area.dir && a.files.every((f) => isInside(f, area.dir)));
  if (holdsPlatforms) return "Mobile App";
  if (!area.parts) return folderTitle(area, projectName);

  const { parts } = area;
  const ownsFolder =
    area.dir &&
    area.files.every((f) => isInside(f, area.dir)) &&
    !all.some((a) => a !== area && a.files.some((f) => isInside(f, area.dir)));
  if (ownsFolder && !CONTAINER_FOLDERS.has(lastFolder(area.dir))) return folderTitle(area, projectName);
  const titles = [...new Set(parts.map((p) => areaTitle({ ...p, parts: undefined }, all, projectName)))];
  if (titles.length === 1 || parts[0].files.length >= area.files.length * 0.65) return titles[0];
  const pair = `${titles[0]} & ${titles[1]}`;
  return titles.length === 2 && pair.length <= MAX_TITLE_LENGTH ? pair : JOINED_TITLES[dominantLayer(area)];
}

function fitTitle(title: string): string {
  if (title.length <= MAX_TITLE_LENGTH) return title;
  const words = title.split(" ");
  while (words.length > 1 && words.join(" ").length > MAX_TITLE_LENGTH) words.pop();
  return words.join(" ").replace(/\s&$/, "").slice(0, MAX_TITLE_LENGTH);
}

function nameAreas(areas: Area[], projectName: string): string[] {
  const titles = areas.map((area) => fitTitle(areaTitle(area, areas, projectName)));
  return titles.map((title, i) => {
    if (titles.indexOf(title) === titles.lastIndexOf(title)) return title;
    // Two `components` folders are told apart by the app they belong to
    const parents = areas[i].dir.split("/").slice(0, -1).reverse();
    const parent = parents.find((name) => !CONTAINER_FOLDERS.has(name.toLowerCase()));
    const own = parent ? fitTitle(`${readableWords(parent)} ${title}`) : null;
    if (own && own !== title && !titles.includes(own)) return own;
    const { parts } = areas[i];
    const mixed = parts ? `${areaTitle({ ...parts[0], parts: undefined }, areas, projectName)} & more` : null;
    if (mixed && mixed.length <= MAX_TITLE_LENGTH && !titles.includes(mixed)) return mixed;
    const topic = titles.indexOf(title) === i ? null : [...areas[i].files].sort(byImportance).map(fileTopic).find(Boolean);
    if (topic && !titles.includes(topic)) return fitTitle(topic);
    const copy = titles.slice(0, i).filter((t) => t === title).length;
    return copy === 0 ? title : `${title.slice(0, MAX_TITLE_LENGTH - 2)} ${copy + 1}`;
  });
}

/** Feature folders inside a large area, biggest first; empty when most files are not sorted into such folders. */
function folderTopics(area: Area, projectName: string): string[] {
  const prefix = area.platform || !area.dir ? 0 : area.dir.split("/").length;
  const ownName = lettersOf(projectName);
  const groups = new Map<string, number>();
  for (const file of area.files) {
    if (!area.platform && !isInside(file, area.dir)) continue;
    const folder = file.folders
      .slice(prefix)
      .find((name) => /^\w/.test(name) && !BUILD_FOLDERS.has(name.toLowerCase()) && lettersOf(name) !== ownName);
    if (folder) groups.set(folder, (groups.get(folder) ?? 0) + 1);
  }
  const sorted = [...groups.entries()].sort((a, b) => b[1] - a[1] || comparePaths(a[0], b[0]));
  const covered = sorted.reduce((sum, [, count]) => sum + count, 0);
  return sorted.length >= 3 && covered >= area.files.length / 2 ? sorted.map(([name]) => readableWords(name)) : [];
}

function describeArea(area: Area, title: string, snapshot: RepoGraphSnapshot, projectName: string): string {
  const paths = new Set(area.files.map((f) => f.path));
  const count = countOf(area.files.length, "file");
  const lead: string[] = [];
  let topics: string[] = [];

  let tables = snapshot.entities.filter((e) => paths.has(e.filePath));
  // Next to real migrations, other SQL files are usually local checks with stand-in tables
  const migrated = tables.filter((e) => /(?:^|\/)migrations\//.test(e.filePath));
  if (migrated.length > 0) tables = migrated;
  const endpoints = area.files.flatMap((f) => f.nodes).filter((n) => n.kind === "api" && n.routePath).length;
  if (dominantLayer(area) === "db" && tables.length >= 2) {
    const usedBy = new Map<string, number>();
    for (const e of snapshot.entities) {
      for (const r of e.relations) usedBy.set(r.targetId, (usedBy.get(r.targetId) ?? 0) + 1);
    }
    topics = [...tables]
      .sort((a, b) => (usedBy.get(b.id) ?? 0) - (usedBy.get(a.id) ?? 0) || b.fields.length - a.fields.length)
      .map((e) => e.friendlyName);
    if (tables.length > MAX_TOPICS) lead.push(`${tables.length} tables`);
  } else {
    if (endpoints >= 2) lead.push(`${endpoints} API routes`);
    const folders = area.files.length > 12 ? folderTopics(area, projectName) : [];
    topics =
      folders.length > 0
        ? folders
        : topicOrder(area).flatMap(
            // `models.py` is best described by the records it defines
            (f) => fileTopic(f) ?? f.nodes.filter((n) => n.kind === "db").map((n) => readableWords(n.technicalName))
          );
  }

  const titleWords = new Set(title.toLowerCase().split(/\W+/));
  const singular = /s$/i.test(title) ? title.toLowerCase().replace(/s$/, "") : null;
  const chosen = new Set<string>();
  for (const raw of topics) {
    let topic = raw.replace(PART_SUFFIX, "");
    // "Git Observer" inside "Observers" only needs to say "Git"
    const words = topic.split(" ");
    const shorter = words.slice(0, -1).join(" ");
    if (shorter && words[words.length - 1].toLowerCase() === singular) topic = shorter;
    topic = withoutProjectName(topic, projectName);
    if (topic.length < 2 || topic.toLowerCase().split(/\W+/).every((w) => titleWords.has(w))) continue;
    chosen.add(topic);
    if (lead.length + chosen.size >= MAX_TOPICS) break;
  }

  if (area.files.length === 1 || chosen.size + lead.length === 0) {
    // For a single file, what it offers says more than repeating its name
    const offers = area.files
      .flatMap((f) => f.nodes)
      .filter((n) => /\.[cm]?[jt]sx?$/.test(n.filePath))
      .flatMap((n) => n.hints.slice(1))
      .map((h) => readableWords(h))
      .filter((h) => h.length > 2 && !h.toLowerCase().split(/\W+/).every((w) => titleWords.has(w)));
    if (offers.length > 0) {
      chosen.clear();
      for (const offer of offers.slice(0, 3)) chosen.add(offer);
    }
  }

  const names = [...chosen];
  if (names.length + lead.length === 0) names.push(...area.files.slice(0, 3).map((f) => path.basename(f.path)));
  const write = () =>
    tables.length > MAX_TOPICS && lead.length > 0 && names.length > 0
      ? `${lead[0]}: ${joinWords(names)}`
      : joinWords([...lead, ...names]);
  while (names.length > 1 && write().length > MAX_TOPICS_LENGTH) names.pop();
  return `${write()} · ${count}`;
}

/** Classes are often prefixed with the product name, which the headline already shows. */
function withoutProjectName(topic: string, projectName: string): string {
  const words = topic.split(" ");
  const own = lettersOf(projectName);
  for (let i = 1; i < words.length; i++) {
    if (lettersOf(words.slice(0, i).join("")) === own) return words.slice(i).join(" ");
  }
  return topic;
}

// ---------------------------------------------------------------- drawing

function areaId(area: Area): string {
  if (area.platform) return `area:${area.platform}`;
  if (area.hub) return `area:${area.hub.path}`;
  if (area.parts && area.dir === area.parts[0].dir) return areaId(area.parts[0]);
  return `area:${area.dir || "."}${area.layer ? `#${area.layer}` : ""}`;
}

function summarizeGitStatus(nodes: RepoNodeRecord[]): RepoNodeRecord["gitStatus"] {
  if (nodes.every((n) => n.gitStatus === "added")) return "added";
  return nodes.some((n) => n.gitStatus === "added" || n.gitStatus === "modified") ? "modified" : "clean";
}

export function buildProjectOverview(
  snapshot: RepoGraphSnapshot,
  projectMeta: Pick<ProjectMetadata, "name" | "description">
): ProjectOverview {
  const files = collectFiles(snapshot);
  if (files.length === 0) return { areas: [], edges: [], fileCount: 0, caption: projectMeta.description ?? "No source files yet" };

  const groups = groupFiles(files);
  const titles = nameAreas(groups, projectMeta.name);
  const groupOfNode = new Map<string, number>();
  groups.forEach((group, i) => {
    for (const file of group.files) for (const node of file.nodes) groupOfNode.set(node.id, i);
  });
  const linksBetween = snapshot.edges.flatMap((edge) => {
    const from = groupOfNode.get(edge.from);
    const to = groupOfNode.get(edge.to);
    return from === undefined || to === undefined || from === to ? [] : [{ edge, from, to }];
  });

  const kinds = groups.map(dominantLayer);
  const isRequest = (edge: BlueprintEdge) => snapshot.nodes.get(edge.to)?.kind === "api";
  // An area whose endpoints are called by the interface is a server, however much other code it holds
  for (const { edge, from, to } of linksBetween) {
    if (kinds[from] === "ui" && kinds[to] === "logic" && isRequest(edge)) kinds[to] = "api";
  }

  const ids: string[] = [];
  for (const group of groups) {
    let id = areaId(group);
    while (ids.includes(id)) id += "+";
    ids.push(id);
  }

  const areas = groups.map((group, i): OverviewArea => {
    const ranked = rankMembers(group, kinds[i]);
    const nodes = group.files.flatMap((f) => f.nodes);
    return {
      id: ids[i],
      kind: kinds[i],
      label: titles[i],
      subtitle: describeArea(group, titles[i], snapshot, projectMeta.name),
      technicalName: group.dir || projectMeta.name,
      filePath: ranked[0].path,
      evidence: "detected",
      hints: [],
      lastChangedAt: Math.max(...nodes.map((n) => n.lastChangedAt)),
      changeCount: nodes.reduce((sum, n) => sum + n.changeCount, 0),
      hasParseError: nodes.some((n) => n.hasParseError),
      gitStatus: summarizeGitStatus(nodes),
      memberFiles: ranked.slice(0, MAX_MEMBER_FILES).map((f) => f.path).sort(comparePaths),
      memberCount: group.files.length,
      memberNodeIds: nodes.map((n) => n.id),
    };
  });

  const between = new Map<string, OverviewEdge>();
  const weights = new Map<string, number>();
  for (const { edge, from, to } of linksBetween) {
    const id = `${ids[from]}->${ids[to]}`;
    const known = between.get(id);
    if (known) {
      known.memberEdgeIds.push(edge.id);
      if (edge.evidence === "detected") known.evidence = "detected";
    } else {
      between.set(id, {
        id,
        from: ids[from],
        to: ids[to],
        evidence: edge.evidence,
        active: false,
        memberEdgeIds: [edge.id],
      });
    }
    const atHome = isAtHome(groups[from], snapshot.nodes.get(edge.from)!.filePath);
    weights.set(id, (weights.get(id) ?? 0) + (isRequest(edge) ? 100 : atHome ? 1 : 0.1));
  }

  // Two areas that use each other get one connection. Requests to an endpoint say more than shared imports;
  // otherwise it points the way most of the links go
  const edges = [...between.values()].filter((edge) => {
    const reverse = between.get(`${edge.to}->${edge.from}`);
    if (!reverse) return true;
    const difference = weights.get(edge.id)! - weights.get(reverse.id)!;
    return difference > 0 || (difference === 0 && edge.id < reverse.id);
  });

  const reach = reachableCounts(areas.map((a) => a.id), edges);
  areas.sort(
    (a, b) =>
      LAYERS.indexOf(a.kind as Layer) - LAYERS.indexOf(b.kind as Layer) ||
      reach.get(b.id)! - reach.get(a.id)! ||
      b.memberCount - a.memberCount ||
      comparePaths(a.id, b.id)
  );
  const position = new Map(areas.map((a, i) => [a.id, i]));
  edges.sort((a, b) => position.get(a.from)! - position.get(b.from)! || position.get(a.to)! - position.get(b.to)!);

  return {
    areas,
    edges,
    fileCount: files.length,
    caption:
      projectMeta.description ??
      `${countOf(areas.length, "area")} across ${countOf(files.length, "file")} — click any block to explore`,
  };
}

/** How many other areas each area leads to, so the drawing reads from top to bottom. */
function reachableCounts(ids: string[], edges: BlueprintEdge[]): Map<string, number> {
  return new Map(
    ids.map((start) => {
      const seen = new Set([start]);
      const queue = [start];
      while (queue.length > 0) {
        const id = queue.pop()!;
        for (const edge of edges) {
          if (edge.from === id && !seen.has(edge.to)) {
            seen.add(edge.to);
            queue.push(edge.to);
          }
        }
      }
      return [start, seen.size - 1];
    })
  );
}

/** Marks which areas are being edited or read right now, in the shape the rest of the pipeline works with. */
export function selectOverviewSlice(
  overview: ProjectOverview,
  snapshot: RepoGraphSnapshot,
  options: { focusFiles: string[]; now: number }
): SlicedGraph {
  const focus = new Set(options.focusFiles.map((f) => f.replace(/\\/g, "/")));
  const activeNodeIds = new Set<string>();
  const readingNodeIds = new Set<string>();
  const nodes = overview.areas.map((area) => {
    const members = area.memberNodeIds.flatMap((id) => snapshot.nodes.get(id) ?? []);
    const edited = members.filter((n) => n.changeCount > 0 && options.now - n.lastChangedAt <= RECENT_EDIT_MS);
    if (edited.length > 0) activeNodeIds.add(area.id);
    if (members.some((n) => focus.has(n.filePath))) readingNodeIds.add(area.id);
    // One old file the parser cannot read does not mean the whole area is being updated
    return { ...area, hasParseError: edited.some((n) => n.hasParseError) };
  });
  return {
    nodes,
    edges: overview.edges.map((e) => ({ ...e, active: activeNodeIds.has(e.from) || activeNodeIds.has(e.to) })),
    activeNodeIds,
    readingNodeIds,
  };
}
