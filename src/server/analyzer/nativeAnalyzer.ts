import path from "node:path";
import type { NodeKind } from "../../shared/types.js";
import { readSupabaseAddress, type ExtractedLink, type FileAnalysisResult, type ProvidedKey } from "./tsAnalyzer.js";

const TYPE_DECLARATION = /\b(?:struct|class|enum|protocol|actor|interface|object|typealias)\s+([A-Z]\w*)/g;
const MAIN_TYPE = /\b(?:struct|class|actor|object)\s+([A-Z]\w*)/g;
const STRING_LITERAL = /"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"/g;
const COMMENT = /\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm;

const DRAWS_SCREENS =
  /:\s*(?:some\s+)?View\b|\bUIViewController\b|\bNSViewController\b|@Composable\b|\bsetContentView\b|:\s*\w*Activity\(/;

function classifyNativeFile(fileName: string, code: string): NodeKind {
  // Case matters: "Preview" and "Review" are not views
  if (/View|Screen|Activity|Fragment|Controller|App\.swift$/.test(fileName)) return "ui";
  if (/API|Api|Client|Network|Service|Push|Sync|Server/.test(fileName)) return "api";
  if (/Model|Store|Database|Repository|Schema|Dao/.test(fileName)) return "db";
  return DRAWS_SCREENS.test(code) ? "ui" : "logic";
}

/** `ios`, `macos` or `android` when the code itself says so; server-side Swift and Kotlin stay unlabelled. */
function detectPlatform(filePath: string, code: string): string | null {
  if (filePath.endsWith(".kt")) {
    return /\bandroidx?\.|\/android\//.test(`/${filePath}\n${code}`) ? "android" : null;
  }
  if (/^\s*import\s+(?:AppKit|Cocoa)\b/m.test(code)) return "macos";
  return /^\s*import\s+(?:UIKit|SwiftUI|WidgetKit|ActivityKit)\b/m.test(code) || /\/ios\//i.test(`/${filePath}`)
    ? "ios"
    : null;
}

/** Lightweight structure of a Swift or Kotlin file: its main type, its role, and the types it refers to. */
export function analyzeNativeFile(filePath: string, source: string): FileAnalysisResult {
  const language = path.extname(filePath).slice(1).toLowerCase() === "kt" ? "kotlin" : "swift";
  const base = path.basename(filePath, path.extname(filePath));
  const uncommented = source.replace(COMMENT, " ");
  const strings = Array.from(uncommented.matchAll(STRING_LITERAL), (m) => m[0].replace(/^"+|"+$/g, ""));
  const code = uncommented.replace(STRING_LITERAL, '""');

  const declaredTypes = Array.from(new Set(Array.from(code.matchAll(TYPE_DECLARATION), (m) => m[1])));
  const declared = new Set(declaredTypes);
  const referencedTypes = Array.from(new Set(code.match(/\b[A-Z][A-Za-z0-9_]+\b/g) ?? [])).filter(
    (name) => !declared.has(name)
  );
  const mainTypes = Array.from(code.matchAll(MAIN_TYPE), (m) => m[1]);
  const name = declared.has(base) ? base : mainTypes.length === 1 ? mainTypes[0] : base;

  const kind = classifyNativeFile(path.basename(filePath), code);
  const nodeId = `${kind}:${filePath}`;
  const platform = detectPlatform(filePath, code);

  const links: ExtractedLink[] = [];
  for (const text of strings) {
    const target = readSupabaseAddress(text);
    if (!target) continue;
    links.push({
      fromNodeId: nodeId,
      targetKey: target.key,
      targetRoute: target.route,
      targetModel: target.model?.toLowerCase(),
      label: "calls",
      evidence: target.evidence,
    });
  }

  // React Native modules, reachable from JavaScript as NativeModules.<name>
  const provides: ProvidedKey[] = [];
  const moduleNames =
    language === "swift"
      ? uncommented.matchAll(/@objc\((\w+)\)/g)
      : uncommented.matchAll(/\bfun\s+getName\(\)[^"\n]*(?:\n[^"\n]*)?"(\w+)"/g);
  for (const m of moduleNames) provides.push({ key: `native:${m[1]}`, nodeId });

  return {
    filePath,
    parseError: false,
    nodes: [
      {
        id: nodeId,
        kind,
        technicalName: name,
        filePath,
        evidence: "detected",
        hints: [language, ...(platform ? [platform] : []), name],
      },
    ],
    links,
    entities: [],
    imports: [],
    discoveredRoutes: [],
    provides,
    declaredTypes,
    referencedTypes,
  };
}
