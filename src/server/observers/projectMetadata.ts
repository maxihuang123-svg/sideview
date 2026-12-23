import fs from "node:fs";
import path from "node:path";
import { isNoiseFolder } from "../analyzer/noise.js";
import { capitalizeWords } from "../naming.js";

/** What the project calls itself, read from its own files. */
export interface ProjectMetadata {
  name: string;
  description: string | null;
}

interface PartialMetadata {
  name?: string | null;
  description?: string | null;
}

const MAX_NAME_LENGTH = 40;
const MAX_DESCRIPTION_LENGTH = 115;
const MIN_CLAUSE_LENGTH = 40;
const MAX_FILE_BYTES = 256 * 1024;

const WEB_MANIFESTS = ["manifest.webmanifest", "manifest.json"];
const README_NAME = /^readme(?:\.(?:md|markdown|mdx|txt))?$/i;

/** Names a template or a folder layout left behind; they say nothing about the project. */
const PLACEHOLDER_NAMES = new Set([
  "api", "app", "backend", "client", "create-react-app-sample", "example", "frontend", "monorepo", "my-app",
  "my-project", "my-v0-project", "new-project", "nextjs-app", "nextjs-boilerplate", "package", "project", "react-app",
  "readme", "root", "server", "temp-app", "untitled", "vite-project", "vite-react-app", "vite-react-shadcn-ts",
  "web", "workspace",
]);
const GENERIC_SUFFIX = /[\s._-]+(?:monorepo|workspace|root)$/i;

/** Sentences about the template, the file itself or the reader instead of the project. */
const BOILERPLATE =
  /^(?:welcome\b|this (?:file|document|readme)\b|this is an? (?:next\.?js|vite|react native|react|expo) (?:project|app) (?:bootstrapped|created)|all project guidance|currently, two official plugins|for (?:setup|installation|more)\b|see\b|note:|status:|version\b)|\bbootstrapped with\b|\bprovides guidance to\b|\bminimal setup to get react\b/i;
const TEMPLATE_HEADING = /^(?:readme|welcome|getting started|about|overview|introduction|react \+ typescript|create react app|table of contents)\b/i;

function readText(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size <= MAX_FILE_BYTES ? fs.readFileSync(filePath, "utf8") : null;
  } catch {
    return null;
  }
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  const raw = readText(filePath);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** `@acme/shop-web` -> `Shop Web`, `SleepPledge` stays as written, template leftovers become null. */
function cleanProjectName(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.includes("__MSG_")) return null;
  const [, scope, unscoped] = raw.trim().match(/^(?:@([^/]+)\/)?(.*)$/)!;
  const isPlaceholder = (name: string) => PLACEHOLDER_NAMES.has(name.toLowerCase().replace(/[\s._]+/g, "-"));

  let name = unscoped.replace(GENERIC_SUFFIX, "");
  if (!name || isPlaceholder(name)) {
    if (!scope) return null;
    // "@acme/web" is only meaningful together with its owner
    name = /^(?:web|app|api|server|client|backend|frontend)$/i.test(name) ? `${scope} ${name}` : scope;
  }
  const readable = capitalizeWords(name.replace(/[-_./]+/g, " ").trim());
  return readable && readable.length <= MAX_NAME_LENGTH ? readable : null;
}

function stripMarkdown(text: string): string {
  return text
    .replace(/!\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])/g, " ")
    .replace(/\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, "$1")
    .replace(/<[^>]+>/g, " ")
    // "**Status:** friends share …" - the bold label announces the sentence, it is not part of it
    .replace(/^\s*(?:\*\*|__)[^*_]{1,40}:\s*(?:\*\*|__)\s*/, "")
    .replace(/(\*\*|__|\*|`|~~)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The first sentence, shortened at a natural pause when it would not fit under the headline. */
function toSummary(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = stripMarkdown(raw);
  if (!text || BOILERPLATE.test(text)) return null;

  // A full stop only ends a sentence if a new one starts, so "e.g. this" and "Node.js" stay whole
  let sentence = text.match(/^.+?[.!?](?=\s+["“„(]?[\p{Lu}\p{N}]|\s*$)/u)?.[0] ?? text;
  sentence = sentence.replace(/[.:;,\s]+$/, "");
  if (sentence.length > MAX_DESCRIPTION_LENGTH) {
    const window = sentence.slice(0, MAX_DESCRIPTION_LENGTH);
    const pause = Math.max(...[" — ", " – ", " - ", "; ", ": ", ", "].map((mark) => window.lastIndexOf(mark)));
    sentence =
      pause >= MIN_CLAUSE_LENGTH ? window.slice(0, pause) : `${window.slice(0, window.lastIndexOf(" ", MAX_DESCRIPTION_LENGTH - 1))}…`;
  }
  if (sentence.split(" ").length < 3) return null;
  return sentence[0].toUpperCase() + sentence.slice(1);
}

function parseMarkdown(raw: string | null): PartialMetadata {
  if (!raw) return {};
  const body = raw
    .replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/i, (_all, title: string) => `\n# ${title.replace(/\s+/g, " ")}\n`);

  let name: string | null = null;
  let description: string | null = null;
  let paragraph: string[] = [];
  let fence: string | null = null;
  const endParagraph = () => {
    description ??= toSummary(paragraph.join(" "));
    paragraph = [];
  };

  const lines = body.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const text = line.trim();
    const mark = text.match(/^(?:```|~~~)/)?.[0];
    if (fence || mark) {
      if (!fence) fence = mark!;
      else if (mark === fence) fence = null;
      endParagraph();
      continue;
    }

    const underlined = text !== "" && /^=+$/.test(lines[index + 1]?.trim() ?? "");
    const heading = text.match(/^#\s+(.+?)\s*#*$/)?.[1] ?? (underlined ? text : null);
    if (heading) {
      endParagraph();
      name ??= readHeadingName(heading);
      continue;
    }
    // Badges, HTML, tables, lists and further headings are layout, not a description
    const isLayout = !text || /^(?:#|<|\||[-*+]\s|\d+[.)]\s|={3,}$|[-*_]{3,}$|\[?!\[|\[[^\]]+\]:)/.test(text);
    if (isLayout) {
      endParagraph();
      continue;
    }
    paragraph.push(text.replace(/^>\s?/, ""));
  }
  endParagraph();
  return { name, description };
}

/** "Loftmates: put the phone away" -> "Loftmates" */
function readHeadingName(heading: string): string | null {
  const text = stripMarkdown(heading)
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/^welcome to\s+/i, "");
  if (!text || TEMPLATE_HEADING.test(text)) return null;
  const title = text.split(/\s+[—–|-]\s+|:\s+|\s+\(/)[0].trim();
  return title.length <= MAX_NAME_LENGTH ? cleanProjectName(title) : null;
}

function readPackageJson(dir: string): PartialMetadata {
  const pkg = readJsonObject(path.join(dir, "package.json"));
  if (!pkg) return {};
  return {
    name: cleanProjectName(pkg.displayName) ?? cleanProjectName(pkg.productName) ?? cleanProjectName(pkg.name),
    description: toSummary(pkg.description),
  };
}

/** The name people see on their home screen: Expo and React Native `app.json`, then web app manifests. */
function readAppManifest(dir: string): PartialMetadata {
  const app = readJsonObject(path.join(dir, "app.json"));
  const expo = app?.expo as Record<string, unknown> | undefined;
  const manifests = ["", "public", "static"]
    .flatMap((folder) => WEB_MANIFESTS.map((file) => readJsonObject(path.join(dir, folder, file))))
    .filter((manifest) => manifest !== null);
  const candidates = [expo, app, ...manifests].filter((source) => source && typeof source === "object");
  return firstOf(
    candidates.map((source) => ({
      name: cleanProjectName(source!.displayName) ?? cleanProjectName(source!.name),
      description: toSummary(source!.description),
    }))
  );
}

function readReadme(dir: string): PartialMetadata {
  try {
    const names = fs.readdirSync(dir).filter((entry) => README_NAME.test(entry));
    const best = names.find((entry) => /\.md$/i.test(entry)) ?? names[0];
    return best ? parseMarkdown(readText(path.join(dir, best))) : {};
  } catch {
    return {};
  }
}

/** Cargo.toml and pyproject.toml */
function readTomlManifests(dir: string): PartialMetadata {
  return firstOf(
    ["pyproject.toml", "Cargo.toml"].map((file) => {
      const section = readText(path.join(dir, file))?.match(
        /^\[(?:package|project|tool\.poetry)\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m
      )?.[1];
      const value = (key: string) => section?.match(new RegExp(`^${key}\\s*=\\s*["']([^"']+)["']`, "m"))?.[1];
      return { name: cleanProjectName(value("name")), description: toSummary(value("description")) };
    })
  );
}

/** A repository without anything at the top often keeps its app one level down (`app/app.json`). */
function readNestedApp(rootDir: string): PartialMetadata {
  try {
    const folders = fs
      .readdirSync(rootDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !isNoiseFolder(entry.name, true))
      .map((entry) => entry.name)
      .sort((a, b) => Number(/^(?:app|mobile)$/i.test(b)) - Number(/^(?:app|mobile)$/i.test(a)) || a.localeCompare(b));
    return firstOf(folders.map((folder) => ({ name: readAppManifest(path.join(rootDir, folder)).name })));
  } catch {
    return {};
  }
}

function firstOf(sources: PartialMetadata[]): PartialMetadata {
  return {
    name: sources.find((s) => s.name)?.name ?? null,
    description: sources.find((s) => s.description)?.description ?? null,
  };
}

/** `2026-12-22-plan-i-want-to-build-20f4475a` -> `Plan I Want To Build` */
function readFolderName(rootDir: string): string {
  const folder = path.basename(rootDir);
  const scratch = folder.match(/^\d{4}-\d{2}-\d{2}-(.+?)(?:-[0-9a-f]{8})?$/i)?.[1];
  return capitalizeWords((scratch ?? folder).replace(/[-_.]+/g, " ").trim()).slice(0, MAX_NAME_LENGTH) || "Workspace";
}

/**
 * Finds the project's real name and one-line summary. Strictly read-only. Each of the two comes from the
 * first source that has it, so a web manifest can supply the name and the README the summary.
 */
export function readProjectMetadata(rootDir: string): ProjectMetadata {
  const root = path.resolve(rootDir);
  const found = firstOf([readPackageJson(root), readAppManifest(root), readReadme(root), readTomlManifests(root)]);
  const name = found.name ?? readNestedApp(root).name ?? readFolderName(root);
  const description =
    found.description ??
    // Agent guides usually open with what the project is
    firstOf(["AGENTS.md", "CLAUDE.md"].map((file) => parseMarkdown(readText(path.join(root, file))))).description ??
    null;
  return { name, description };
}

/** True for files whose change may rename or re-describe the project. */
export function isProjectMetadataFile(relativePath: string): boolean {
  return /^(?:[^/]+\/){0,2}(?:package\.json|app\.json|manifest\.(?:webmanifest|json)|readme(?:\.\w+)?|pyproject\.toml|cargo\.toml|agents\.md|claude\.md)$/i.test(
    relativePath
  );
}
