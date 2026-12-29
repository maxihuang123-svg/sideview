import path from "node:path";
import type { NodeKind, ProjectActivity } from "../../shared/types.js";
import type { RepoGraphSnapshot } from "../analyzer/index.js";
import { splitWords } from "../naming.js";
import type { FileChangeEvent } from "../watcher.js";

const sources = new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "py", "go", "rs", "rb", "php",
  "java", "kt", "swift", "vue", "svelte", "c", "cc", "cpp", "h", "cs", "scala", "r", "sh", "ps1", "dart", "lua"]);
const roles = { ui: "screen", style: "appearance", api: "requests", db: "data", logic: "work", external: "work" } as const;

function taskFor(file: string, role?: NodeKind): ProjectActivity["task"] | null {
  const name = file.toLowerCase();
  const ext = path.posix.extname(name).slice(1);
  if (!ext || /(?:^|\/)(?:~\$|credentials?\b|secrets?\b|private[_-]?key\b)|\.(?:min\.[a-z]+|lock|log|map|generated\.\w+)$/.test(name)) return null;
  if (/\.(?:mdx?|txt|rst|tex|docx?|odt|rtf|pdf|pages)$/.test(name)) return "writing";
  if (/\.(?:csv|xlsx?|tsv|ods|numbers)$/.test(name)) return "sheet";
  if (/\.(?:pptx?|keynote|odp)$/.test(name)) return "presentation";
  if (/\.(?:png|svg|jpe?g|webp|gif|avif|ico|psd|fig|sketch|ai)$/.test(name)) return "graphics";
  if (/\.(?:mov|mp[34]|wav|ogg|webm|flac|m4a|m4v|avi)$/.test(name)) return "media";
  if (/\.(?:ipynb|rmd|qmd)$/.test(name)) return "analysis";
  if (/\.(?:css|scss|sass|less)$/.test(name)) return "appearance";
  if (/\.(?:sql|prisma|graphql|gql)$/.test(name)) return "data";
  if (/\.(?:htm[l]?|svelte|vue)$/.test(name)) return "screen";
  if (/(?:^|[/.])bench(?:marks?)?[/.]/.test(name)) return "measurements";
  if (/(?:^|[._/\\-])(?:__tests__|tests?|specs?|e2e)(?:[._/\\-]|$)/.test(name)) return "checks";
  if (/(?:^|\/)(?:package|tsconfig|settings|config|composer|pyproject)\.|\.config\.|\.(?:toml|ini|cfg)$/.test(name)) return "settings";
  if (/\.(?:ya?ml|json|jsonl|xml|geojson)$/.test(name)) return "files";
  if (!sources.has(ext)) return null;
  if (role) return roles[role];
  if (/\.(?:jsx|tsx)$|(?:^|\/)(?:screens|pages|views|components)\//.test(name)) return "screen";
  if (/(?:^|\/)(?:api|routes|endpoints)\//.test(name)) return "requests";
  return "work";
}

/** Only use a short display name. Never open a document, picture or spreadsheet to describe a save. */
function subjectFor(file: string, task: ProjectActivity["task"]): string {
  if (task === "settings" || task === "measurements") return "";
  const { name, dir } = path.posix.parse(file);
  const words = (value: string) => splitWords(value)
    .replace(/\b(?:spec|test|tests|e2e|impl|implementation|main|api|utils|schema|styles|module|layout)\b/gi, "")
    .replace(/\s+/g, " ").trim();
  let label = words(name);
  if (!label && ["page", "index", "route"].includes(name)) label = words(path.posix.basename(dir));
  if (!label || label.length > 44 || /(?:[A-Za-z0-9]{24}|\d{6})/.test(label)) return "";
  if (/^readme$/i.test(label)) return "Project guide";
  if (/^changelog$/i.test(label)) return "Release notes";
  if (/^sign ?in$/i.test(label)) return "Sign-in";
  return label[0].toUpperCase() + label.slice(1).toLowerCase();
}

export class ProjectActivityLog {
  private entries: ProjectActivity[] = [];

  get recent(): ProjectActivity[] { return this.entries; }
  clear(): void { this.entries = []; }

  record(changes: FileChangeEvent[], snapshot: RepoGraphSnapshot): void {
    if (!changes.length) return;
    const kinds = new Map<string, NodeKind>();
    for (const node of snapshot.nodes.values()) kinds.set(node.filePath, node.kind);
    const recent = [...this.entries];
    for (const event of changes) {
      const file = event.relativePath.replace(/\\/g, "/");
      const task = taskFor(file, kinds.get(file));
      if (!task) continue;
      const subject = subjectFor(file, task);
      const change = event.kind === "create" ? "added" : event.kind === "delete" ? "removed" : "updated";
      // Collapse editor write bursts, including a save immediately following a create.
      const last = recent.findIndex((row) => row.task === task && row.subject === subject &&
        row.change !== "removed" && change !== "removed" && Math.abs(event.timestamp - row.timestamp) < 30_000);
      const earlier = last < 0 ? undefined : recent.splice(last, 1)[0];
      recent.unshift({ source: "project", task, subject, change: earlier?.change ?? change, timestamp: event.timestamp });
      if (recent.length > 12) recent.pop();
    }
    this.entries = recent;
  }
}
