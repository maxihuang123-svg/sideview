/** Turning names from code into words people read. Shared by block labels, area titles and the project name. */

const SPECIAL_WORDS = new Map(
  [
    "AI", "API", "CLI", "CSS", "DB", "HTML", "HTTP", "ID", "iOS", "JSON", "macOS", "OTLP", "PDF", "QR", "SDK", "SQL",
    "UI", "URL", "UX",
  ].map((word) => [word.toLowerCase(), word])
);

const TECHNICAL_WORDS =
  /\b(?:tsx|jsx|ts|js|py|go|rs|controller|router|route|handler|service|model|page|view|screen|component|index)\b/gi;

/** `useLoftInvites` -> `Loft Invites`, `GET /api/search` -> `search` */
export function splitWords(raw: string): string {
  return raw
    .replace(/^(?:GET|POST|PUT|PATCH|DELETE|API)\s+/i, "")
    .replace(/^\/api\/?/i, "")
    .replace(/^use(?=[A-Z])/, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(TECHNICAL_WORDS, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function titleCase(text: string): string {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => SPECIAL_WORDS.get(w.toLowerCase()) ?? w[0].toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

/** Like `titleCase`, but keeps capitals the author chose, so "SleepPledge" stays "SleepPledge". */
export function capitalizeWords(text: string): string {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => SPECIAL_WORDS.get(w.toLowerCase()) ?? w[0].toUpperCase() + w.slice(1))
    .join(" ");
}

/** "A, B & C" */
export function joinWords(items: string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} & ${items[items.length - 1]}`;
}

export function countOf(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
