import path from "node:path";
import { parseSync } from "oxc-parser";
import type { DataField, EvidenceLevel, NodeKind } from "../../shared/types.js";

export interface ExtractedNode {
  id: string;
  kind: NodeKind;
  technicalName: string;
  filePath: string;
  line?: number;
  routePath?: string;
  evidence: EvidenceLevel;
  hints: string[];
}

export interface ExtractedLink {
  fromNodeId: string;
  targetSpecifier?: string;
  targetRoute?: string;
  targetModel?: string;
  /** Matches a `ProvidedKey` in another file, for calls that go by name instead of by import or address. */
  targetKey?: string;
  label?: string;
  evidence: EvidenceLevel;
}

/**
 * Something other files can reach by name: `native:Camera` (React Native module), `callable:createOrder`
 * (Firebase function) or `rpc:add_member` (database function).
 */
export interface ProvidedKey {
  key: string;
  nodeId: string;
}

export interface ExtractedEntity {
  id: string;
  name: string;
  filePath: string;
  fields: DataField[];
  relations: Array<{ field: string; target: string; targetId: string }>;
}

export interface FileAnalysisResult {
  filePath: string;
  parseError: boolean;
  nodes: ExtractedNode[];
  links: ExtractedLink[];
  entities: ExtractedEntity[];
  imports: string[];
  discoveredRoutes: string[];
  provides?: ProvidedKey[];
  /** Swift and Kotlin see each other's types without imports, so files are linked by the types they mention. */
  declaredTypes?: string[];
  referencedTypes?: string[];
}

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "all", "use", "route"]);
const NEXT_ROUTE_HANDLERS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const DB_ORM_METHODS = new Set([
  "findMany",
  "findFirst",
  "findUnique",
  "create",
  "createMany",
  "update",
  "updateMany",
  "upsert",
  "delete",
  "deleteMany",
  "findFirstOrThrow",
  "findUniqueOrThrow",
  "count",
  "aggregate",
  "groupBy",
  "select",
  "insert",
  "query",
]);

const TRPC_IDENTIFIERS = new Set(["publicProcedure", "protectedProcedure", "createTRPCRouter", "initTRPC"]);
const FIREBASE_HTTP_TRIGGERS = new Set(["onCall", "onRequest"]);
/** Addresses only a server compares against; "/about" could just as well be a menu highlighting its current page. */
const SERVER_PATH = /^\/(?:api|v\d+)(?:\/|$)/;

type AstNode = Record<string, unknown>;

function walkAst(node: unknown, visit: (n: AstNode) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  const obj = node as AstNode;
  if (typeof obj.type === "string") {
    visit(obj);
  }
  for (const key of Object.keys(obj)) {
    if (key === "start" || key === "end" || key === "loc") continue;
    const val = obj[key];
    if (val && typeof val === "object") {
      walkAst(val, visit);
    }
  }
}

function getStringLiteral(node: unknown): string | null {
  if (!node || typeof node !== "object") return null;
  const obj = node as AstNode;
  if (obj.type === "Literal" && typeof obj.value === "string") {
    return obj.value;
  }
  if (obj.type === "TemplateLiteral" && Array.isArray(obj.quasis) && obj.quasis.length > 0) {
    const first = obj.quasis[0] as AstNode;
    const cooked = (first.value as AstNode | undefined)?.cooked;
    if (typeof cooked === "string") return cooked;
  }
  return null;
}

function getPropertyKeyName(prop: AstNode): string | null {
  const keyNode = prop.key as AstNode | undefined;
  if (!keyNode) return null;
  if (keyNode.type === "Identifier" && typeof keyNode.name === "string") return keyNode.name;
  return getStringLiteral(keyNode);
}

export function friendlyFieldName(raw: string): string {
  return raw
    .replace(/_id$/i, " ID")
    .replace(/Id$/, " ID")
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim()
    .replace(/^\w/, (c) => c.toUpperCase());
}

export function inferFrontendRoute(filePath: string): string | undefined {
  const norm = filePath.replace(/\\/g, "/");

  const appMatch = norm.match(/(?:^|\/)app\/(.*)\/page\.(?:tsx|jsx|ts|js)$/);
  if (appMatch) {
    const cleaned = appMatch[1]
      .split("/")
      .filter((seg) => !seg.startsWith("(") && !seg.endsWith(")"))
      .join("/");
    return "/" + cleaned;
  }
  if (/(?:^|\/)app\/page\.(?:tsx|jsx|ts|js)$/.test(norm)) {
    return "/";
  }

  const pagesMatch = norm.match(/(?:^|\/)(?:pages|routes|views|screens)\/(.+)\.(?:tsx|jsx|ts|js)$/);
  if (pagesMatch) {
    let route = pagesMatch[1]
      .replace(/\/index$/i, "")
      .replace(/^index$/i, "")
      .replace(/^home$/i, "");
    if (!route) return "/";
    route = route
      .split("/")
      .map((part) => part.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase())
      .join("/");
    return "/" + route;
  }

  return undefined;
}

export function inferNextApiRoute(filePath: string): string | undefined {
  const norm = filePath.replace(/\\/g, "/");
  const appApi = norm.match(/(?:^|\/)app\/(api(?:\/.*)?)\/route\.(?:ts|js)$/);
  if (appApi) return "/" + appApi[1];
  const pagesApi = norm.match(/(?:^|\/)pages\/(api(?:\/.*)?)\.(?:ts|js)$/);
  if (pagesApi) return "/" + pagesApi[1].replace(/\/index$/, "");
  return undefined;
}

export function isNextMiddlewareFile(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/");
  return /(?:^|\/)(?:src\/)?(?:middleware|proxy)\.(?:ts|js|mts|mjs)$/.test(norm);
}

function classifyJsFileKind(
  filePath: string,
  hasJsx: boolean,
  hasRoutes: boolean,
  hasServerActions: boolean,
  hasTrpc: boolean,
  isMiddleware: boolean,
  hasUseClient: boolean,
  browser: { rendersDom: boolean; storesData: boolean }
): NodeKind {
  // In a monorepo, "apps/api/" names the whole app; it says nothing about the role of each file inside
  const lower = filePath.replace(/\\/g, "/").toLowerCase().replace(/^apps\/[^/]+(?=\/)/, "");
  if (hasRoutes || hasServerActions || hasTrpc || isMiddleware) return "api";
  if (
    lower.includes("/api/") ||
    lower.includes("/routes/") ||
    lower.includes("/controllers/") ||
    lower.includes("/endpoints/") ||
    lower.includes("/trpc/") ||
    lower.includes("/resolvers") ||
    lower.includes("/actions")
  ) {
    return hasJsx || hasUseClient ? "ui" : "api";
  }
  if (
    lower.includes("/db/") ||
    lower.includes("/database/") ||
    lower.includes("/models/") ||
    lower.includes("/schema") ||
    lower.includes("/repositories/") ||
    lower.includes("prisma") ||
    lower.includes("drizzle")
  ) {
    return "db";
  }
  if (
    hasJsx ||
    hasUseClient ||
    lower.endsWith(".tsx") ||
    lower.endsWith(".jsx") ||
    lower.includes("/components/") ||
    lower.includes("/pages/") ||
    lower.includes("/screens/") ||
    lower.includes("/views/") ||
    lower.includes("/ui/")
  ) {
    return "ui";
  }
  // Apps without a framework: the file that keeps data in the browser, and the one that draws the page
  if (browser.storesData && /(?:^|\/)[^/]*(?:store|storage|database|db)\.[cm]?[jt]s$/.test(lower)) return "db";
  return browser.rendersDom ? "ui" : "logic";
}

function cleanFileSymbolName(filePath: string): string {
  const base = path.basename(filePath, path.extname(filePath));
  if (base.toLowerCase() === "index" || base.toLowerCase() === "page" || base.toLowerCase() === "route") {
    const parent = path.basename(path.dirname(filePath));
    return parent && parent !== "." && parent !== "src" ? parent : base;
  }
  return base;
}

interface FileExports {
  names: string[];
  functions: string[];
  classes: string[];
  defaultName: string | null;
}

/** Reads one `export` statement; type-only exports do not say what a file does and are left out. */
function collectExports(statement: AstNode, found: FileExports): void {
  const isDefault = statement.type === "ExportDefaultDeclaration";
  const add = (id: unknown, list?: string[]) => {
    const name = (id as AstNode | undefined)?.name;
    if (typeof name !== "string") return;
    found.names.push(name);
    list?.push(name);
    if (isDefault) found.defaultName = name;
  };

  const decl = statement.declaration as AstNode | undefined;
  if (decl?.type === "FunctionDeclaration") add(decl.id, found.functions);
  else if (decl?.type === "ClassDeclaration") add(decl.id, found.classes);
  else if (decl?.type === "Identifier") add(decl);
  else if (decl?.type === "VariableDeclaration" && Array.isArray(decl.declarations)) {
    for (const d of decl.declarations as AstNode[]) {
      const init = (d.init as AstNode | undefined)?.type;
      const isFunction = init === "ArrowFunctionExpression" || init === "FunctionExpression";
      add(d.id, isFunction ? found.functions : undefined);
    }
  }
  if (!statement.source && statement.exportKind !== "type" && Array.isArray(statement.specifiers)) {
    for (const specifier of statement.specifiers as AstNode[]) {
      if (specifier.exportKind !== "type") add(specifier.exported);
    }
  }
}

function comparableName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/(?<=.)(?:view|page|screen|component)$/, "");
}

/**
 * The one name that stands for a file. A helper that merely happens to be exported first must never win,
 * so without a clear main export the file keeps its own name.
 */
function choosePrimaryName(filePath: string, exported: FileExports): string {
  const fileName = cleanFileSymbolName(filePath);
  const wanted = comparableName(fileName);
  return (
    exported.names.find((name) => comparableName(name) === wanted) ??
    exported.defaultName ??
    exported.classes[0] ??
    // `searchRanker.ts` that exports nothing but `rankProducts()` is about exactly that
    (exported.names.length === 1 ? exported.functions[0] : undefined) ??
    fileName
  );
}

function mentionsIdentifier(program: unknown, names: ReadonlySet<string>): boolean {
  let found = false;
  walkAst(program, (n) => {
    found ||= n.type === "Identifier" && names.has(String(n.name));
  });
  return found;
}

function propertyName(node: AstNode | undefined): string | null {
  const property = node?.type === "MemberExpression" ? (node.property as AstNode | undefined) : undefined;
  return property?.type === "Identifier" && typeof property.name === "string" ? property.name : null;
}

/** `pathname`, `url.pathname`, `new URL(req.url).pathname` */
function isRequestPath(node: unknown): boolean {
  const n = node as AstNode | undefined;
  return (n?.type === "Identifier" && n.name === "pathname") || propertyName(n) === "pathname";
}

function readEquality(node: AstNode, isSubject: (side: unknown) => boolean): string | null {
  if (node.type !== "BinaryExpression" || (node.operator !== "===" && node.operator !== "==")) return null;
  if (isSubject(node.left)) return getStringLiteral(node.right);
  if (isSubject(node.right)) return getStringLiteral(node.left);
  return null;
}

/** The method in `pathname === "/api/state" && req.method === "GET"`, if the condition names exactly one. */
function readRequestMethod(condition: unknown): string | null {
  const methods = new Set<string>();
  const isMethod = (side: unknown) => {
    const n = side as AstNode | undefined;
    return (n?.type === "Identifier" && n.name === "method") || propertyName(n) === "method";
  };
  walkAst(condition, (n) => {
    const value = readEquality(n, isMethod);
    if (value) methods.add(value.toUpperCase());
  });
  return methods.size === 1 ? methods.values().next().value! : null;
}

interface RawRoute {
  method: string;
  routePath: string;
}

/** Drops broad checks such as `startsWith("/api/")` when the same file also names the exact addresses. */
function narrowRawRoutes(routes: RawRoute[]): RawRoute[] {
  const exact = routes.filter((r) => !r.routePath.endsWith("/*"));
  return routes.filter((route) => {
    if (route.routePath.endsWith("/*")) {
      const base = route.routePath.slice(0, -2);
      return !exact.some((r) => r.routePath === base || r.routePath.startsWith(base + "/"));
    }
    return route.method !== "API" || !exact.some((r) => r.routePath === route.routePath && r.method !== "API");
  });
}

function extractDrizzleColumns(objArg: unknown): DataField[] {
  if (!objArg || typeof objArg !== "object") return [];
  const obj = objArg as AstNode;
  if (obj.type !== "ObjectExpression" || !Array.isArray(obj.properties)) return [];

  const fields: DataField[] = [];
  for (const prop of obj.properties as AstNode[]) {
    if (prop.type !== "Property") continue;
    const name = getPropertyKeyName(prop);
    if (!name) continue;

    let colType = "text";
    let isKey = name.toLowerCase() === "id";
    walkAst(prop.value, (inner) => {
      if (inner.type === "CallExpression") {
        const callee = inner.callee as AstNode | undefined;
        if (callee?.type === "Identifier" && typeof callee.name === "string") {
          colType = callee.name;
        } else if (callee?.type === "MemberExpression") {
          const m = (callee.property as AstNode | undefined)?.name;
          if (m === "primaryKey") isKey = true;
        }
      }
    });

    fields.push({
      name,
      friendlyName: friendlyFieldName(name),
      type: colType,
      isKey,
    });
  }
  return fields;
}

function looksLikeTrpcProcedure(node: unknown): boolean {
  let found = false;
  walkAst(node, (inner) => {
    if (found) return;
    if (inner.type === "Identifier" && (inner.name === "publicProcedure" || inner.name === "protectedProcedure")) {
      found = true;
    }
    if (inner.type === "MemberExpression") {
      const prop = inner.property as AstNode | undefined;
      if (prop?.type === "Identifier" && (prop.name === "query" || prop.name === "mutation")) {
        found = true;
      }
    }
  });
  return found;
}

/** `router({ items: router({...}) })` or `router({ items: itemsRouter })`: a namespace, not a callable procedure. */
function isTrpcNamespace(value: AstNode | undefined): boolean {
  if (value?.type === "Identifier") return /router$/i.test(String(value.name));
  const callee = value?.type === "CallExpression" ? (value.callee as AstNode | undefined) : undefined;
  return callee?.type === "Identifier" && (callee.name === "router" || callee.name === "createTRPCRouter");
}

const DOM_ACCESS = new Set(["getElementById", "querySelector", "querySelectorAll", "createElement", "body"]);

/** Browsers resolve `new Worker("worker.js")` and `<script src="app.js">` next to the page, without a "./". */
export function asRelativeSpecifier(target: string): string {
  return /^(?:\.|\/|[a-z][a-z0-9+.-]*:)/i.test(target) ? target : `./${target}`;
}

/** `"./worker.js"` or `new URL("./worker.js", import.meta.url)` */
function readScriptAddress(arg: unknown): string | null {
  const node = arg as AstNode | undefined;
  const isUrl = node?.type === "NewExpression" && (node.callee as AstNode | undefined)?.name === "URL";
  return getStringLiteral(isUrl ? (node.arguments as unknown[] | undefined)?.[0] : arg);
}

function isSupabaseClient(node: AstNode | undefined): boolean {
  if (/supabase/i.test(propertyName(node) ?? "")) return true;
  const names = getMemberChain(node);
  if (names.length > 0) return names.some((name) => /supabase/i.test(name)) || /^(?:sb|db|client)$/i.test(names[0]);
  // supabase.schema("private").from("members")
  const callee = node?.type === "CallExpression" ? (node.callee as AstNode | undefined) : undefined;
  return callee?.type === "MemberExpression" && isSupabaseClient(callee.object as AstNode | undefined);
}

/**
 * What a Supabase address points at. `/rest/v1/rpc/` followed by a variable still proves that the database's
 * functions are called, only not which one, so it is marked as inferred.
 */
export function readSupabaseAddress(
  address: string
): { key?: string; route?: string; model?: string; evidence: EvidenceLevel } | null {
  const match = address.match(/\/?(rest\/v1\/rpc|rest\/v1|functions\/v1)\/([\w-]*)/);
  if (!match) return null;
  const [, area, name] = match;
  if (area === "rest/v1/rpc") {
    return name ? { key: `rpc:${name.toLowerCase()}`, evidence: "detected" } : { key: "rpc:*", evidence: "inferred" };
  }
  if (!name) return null;
  return area === "rest/v1"
    ? { model: name, evidence: "detected" }
    : { route: `/functions/v1/${name}`, evidence: "detected" };
}

/** Only directives at the top of the file count; "use server" inside one function leaves the file a screen. */
function readFileDirectives(program: unknown): Set<string> {
  const directives = new Set<string>();
  for (const statement of ((program as AstNode).body as AstNode[] | undefined) ?? []) {
    if (typeof statement.directive !== "string") break;
    directives.add(statement.directive);
  }
  return directives;
}

function getMemberChain(node: unknown): string[] {
  const parts: string[] = [];
  let cur = node as AstNode | undefined;
  while (cur) {
    if (cur.type === "MemberExpression") {
      const prop = cur.property as AstNode | undefined;
      if (prop?.type === "Identifier" && typeof prop.name === "string") {
        parts.unshift(prop.name);
      } else {
        return [];
      }
      cur = cur.object as AstNode | undefined;
    } else if (cur.type === "Identifier" && typeof cur.name === "string") {
      parts.unshift(cur.name);
      break;
    } else {
      return [];
    }
  }
  return parts;
}

export function analyzeTypeScriptFile(
  filePath: string,
  source: string,
  workspacePrefixes?: Set<string>
): FileAnalysisResult {
  const imports: string[] = [];
  const nodes: ExtractedNode[] = [];
  const links: ExtractedLink[] = [];
  const entities: ExtractedEntity[] = [];
  const discoveredRoutes: string[] = [];

  const parsed = parseSync(filePath, source, { sourceType: "module" });
  if (parsed.errors && parsed.errors.length > 0) {
    return {
      filePath,
      parseError: true,
      nodes: [],
      links: [],
      entities: [],
      imports: [],
      discoveredRoutes: [],
    };
  }

  let hasJsx = false;
  const directives = readFileDirectives(parsed.program);
  const hasServerActions = directives.has("use server");
  const hasUseClient = directives.has("use client");
  const isMiddleware = isNextMiddlewareFile(filePath);
  // Real code only: the same words inside a string or comment do not make a file an API
  const hasTrpc =
    Array.from(TRPC_IDENTIFIERS).some((name) => source.includes(name)) &&
    mentionsIdentifier(parsed.program, TRPC_IDENTIFIERS);
  const exported: FileExports = { names: [], functions: [], classes: [], defaultName: null };
  const exportedNames = exported.names;
  const apiEndpoints: Array<{ method: string; routePath: string; idOverride?: string; hint?: string }> = [];
  const apiFetches: string[] = [];
  const dbModelsTouched = new Set<string>();
  const drizzleTables: Array<{ name: string; fields: DataField[] }> = [];
  const routerPaths = new Set<string>();
  let hasGqlTemplate = false;
  let rendersDom = false;
  let storesData = false;
  const rawRoutes: RawRoute[] = [];
  const requestMethods = new Map<AstNode, string>();
  const targetKeys = new Map<string, EvidenceLevel>();
  const callables: string[] = [];
  const mayCallFirebase = /callable|firebase\/functions/i.test(source);

  walkAst(parsed.program, (n) => {
    if (n.type === "JSXElement" || n.type === "JSXFragment") {
      hasJsx = true;
    }

    // Includes `export { x } from "./x"` in barrel files and `lazy(() => import("./Panel"))`
    if (
      n.type === "ImportDeclaration" ||
      n.type === "ImportExpression" ||
      n.type === "ExportNamedDeclaration" ||
      n.type === "ExportAllDeclaration"
    ) {
      const src = getStringLiteral(n.source);
      if (src) imports.push(src);
    }

    if (n.type === "ExportNamedDeclaration" || n.type === "ExportDefaultDeclaration") {
      collectExports(n, exported);

      // Firebase functions: export const createOrder = onCall(...)
      const decl = n.declaration as AstNode | undefined;
      for (const d of (decl?.declarations as AstNode[] | undefined) ?? []) {
        const init = d.init as AstNode | undefined;
        const trigger = init?.type === "CallExpression" ? (init.callee as AstNode | undefined) : undefined;
        const triggerName = trigger?.type === "Identifier" ? trigger.name : propertyName(trigger);
        const name = (d.id as AstNode | undefined)?.name;
        if (typeof name === "string" && FIREBASE_HTTP_TRIGGERS.has(String(triggerName))) {
          callables.push(name);
          apiEndpoints.push({ method: "API", routePath: `/${name}`, hint: "firebase" });
        }
      }
    }

    // Plain Node servers and workers: if (pathname === "/api/state" && req.method === "GET") { ... }
    if (n.type === "IfStatement") {
      const method = readRequestMethod(n.test);
      if (method) walkAst(n.test, (inner) => requestMethods.set(inner, method));
    }
    if (n.type === "BinaryExpression") {
      const routePath = readEquality(n, isRequestPath);
      if (routePath && SERVER_PATH.test(routePath)) {
        rawRoutes.push({ method: requestMethods.get(n) ?? "API", routePath });
      }
    }
    if (n.type === "SwitchStatement" && isRequestPath(n.discriminant)) {
      for (const branch of (n.cases as AstNode[] | undefined) ?? []) {
        const routePath = getStringLiteral(branch.test);
        if (routePath && SERVER_PATH.test(routePath)) rawRoutes.push({ method: "API", routePath });
      }
    }

    // new EventSource("/api/events"), new Worker("./worker.js")
    if (n.type === "NewExpression") {
      const created = n.callee as AstNode | undefined;
      const name = created?.type === "Identifier" ? created.name : propertyName(created);
      const firstArg = (n.arguments as unknown[] | undefined)?.[0];
      const target = getStringLiteral(firstArg);
      if (name === "EventSource" && target) {
        const route = target.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
        if (route.startsWith("/")) apiFetches.push(route);
      }
      const script = name === "Worker" || name === "SharedWorker" ? readScriptAddress(firstArg) : null;
      if (script) imports.push(asRelativeSpecifier(script));
    }

    if (n.type === "MemberExpression") {
      const objectName = (n.object as AstNode | undefined)?.name;
      const property = propertyName(n);
      if (objectName === "document" && property) rendersDom ||= DOM_ACCESS.has(property);
      // React Native: NativeModules.Camera
      if (objectName === "NativeModules" && property) targetKeys.set(`native:${property}`, "detected");
    }
    if (n.type === "Identifier" && (n.name === "localStorage" || n.name === "indexedDB")) storesData = true;

    // Supabase over plain HTTP: `${url}/rest/v1/rpc/add_member`
    const address = n.type === "TemplateElement" ? (n.value as AstNode | undefined)?.cooked : getStringLiteral(n);
    if (typeof address === "string" && address.includes("/v1/")) {
      const target = readSupabaseAddress(address);
      if (target?.key) targetKeys.set(target.key, target.evidence);
      if (target?.route) apiFetches.push(target.route);
      if (target?.model) dbModelsTouched.add(target.model);
    }

    // GraphQL `gql` tagged template literal
    if (n.type === "TaggedTemplateExpression") {
      const tag = n.tag as AstNode | undefined;
      if (tag?.type === "Identifier" && tag.name === "gql") {
        hasGqlTemplate = true;
      }
    }

    // GraphQL resolver objects: { Query: { products: ... }, Mutation: { createProduct: ... } }
    if (n.type === "Property") {
      const keyName = getPropertyKeyName(n);
      const val = n.value as AstNode | undefined;
      if ((keyName === "Query" || keyName === "Mutation") && val?.type === "ObjectExpression" && Array.isArray(val.properties)) {
        for (const sub of val.properties as AstNode[]) {
          if (sub.type !== "Property") continue;
          const fieldName = getPropertyKeyName(sub);
          if (fieldName) {
            apiEndpoints.push({
              method: "GQL",
              routePath: `/graphql/${fieldName}`,
              idOverride: `api:GQL:${fieldName}`,
              hint: `graphql-${keyName.toLowerCase()}`,
            });
          }
        }
      }
    }

    // React Router <Route path="/search" />
    if (n.type === "JSXOpeningElement") {
      const nameNode = n.name as AstNode | undefined;
      if (nameNode?.type === "JSXIdentifier" && nameNode.name === "Route" && Array.isArray(n.attributes)) {
        for (const attr of n.attributes as AstNode[]) {
          const attrName = (attr.name as AstNode | undefined)?.name;
          if (attrName === "path") {
            const routeVal = getStringLiteral(attr.value);
            if (routeVal && routeVal.startsWith("/")) {
              routerPaths.add(routeVal);
            }
          }
        }
      }
    }

    if (n.type === "CallExpression") {
      const callee = n.callee as AstNode | undefined;
      const args = Array.isArray(n.arguments) ? n.arguments : [];

      // fetch("/api/...")
      if (callee?.type === "Identifier" && callee.name === "fetch" && args.length > 0) {
        const url = getStringLiteral(args[0]);
        if (url && (url.startsWith("/api") || url.includes("/api/"))) {
          const normalized = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
          apiFetches.push(normalized);
        }
      }

      // tRPC router({ procName: publicProcedure.query(...) }) or createTRPCRouter({ ... })
      if (
        callee?.type === "Identifier" &&
        (callee.name === "router" || callee.name === "createTRPCRouter") &&
        args.length >= 1 &&
        (args[0] as AstNode)?.type === "ObjectExpression"
      ) {
        const objArg = args[0] as AstNode;
        for (const prop of (objArg.properties as AstNode[]) ?? []) {
          if (prop.type !== "Property") continue;
          const procName = getPropertyKeyName(prop);
          if (isTrpcNamespace(prop.value as AstNode | undefined)) continue;
          if (procName && (hasTrpc || looksLikeTrpcProcedure(prop.value))) {
            apiEndpoints.push({
              method: "TRPC",
              routePath: `/trpc/${procName}`,
              idOverride: `api:TRPC:${procName}`,
              hint: "trpc",
            });
          }
        }
      }

      // Drizzle pgTable / sqliteTable / mysqlTable
      if (
        callee?.type === "Identifier" &&
        typeof callee.name === "string" &&
        /^(?:pg|mysql|sqlite)Table$/.test(callee.name) &&
        args.length > 0
      ) {
        const tableName = getStringLiteral(args[0]);
        if (tableName) {
          drizzleTables.push({
            name: tableName,
            fields: extractDrizzleColumns(args[1]),
          });
        }
      }

      if (mayCallFirebase) {
        for (const arg of args) {
          const name = getStringLiteral(arg);
          if (name && /^[a-z]+(?:[A-Z][a-z0-9]*)+$/.test(name)) targetKeys.set(`callable:${name}`, "detected");
        }
      }

      if (callee?.type === "MemberExpression") {
        const prop = callee.property as AstNode | undefined;
        const obj = callee.object as AstNode | undefined;
        const methodName = prop?.type === "Identifier" && typeof prop.name === "string" ? prop.name : null;
        const firstArg = getStringLiteral(args[0]);

        // if (pathname.startsWith("/api/")) { ... }
        if (methodName === "startsWith" && firstArg && isRequestPath(obj) && SERVER_PATH.test(firstArg)) {
          rawRoutes.push({
            method: requestMethods.get(n) ?? "API",
            routePath: `${firstArg.replace(/\/+$/, "")}/*`,
          });
        }

        const worklet = methodName === "addModule" ? readScriptAddress(args[0]) : null;
        if (worklet) imports.push(asRelativeSpecifier(worklet));
        if (firstArg && /^TurboModuleRegistry$/.test(String(obj?.name)) && /^get/.test(methodName ?? "")) {
          targetKeys.set(`native:${firstArg}`, "detected");
        }

        // supabase.from("members"), supabase.rpc("add_member"), supabase.functions.invoke("send-mail")
        if (firstArg && (methodName === "from" || methodName === "rpc" || methodName === "invoke")) {
          if (isSupabaseClient(obj)) {
            if (methodName === "from") dbModelsTouched.add(firstArg);
            else if (methodName === "rpc") targetKeys.set(`rpc:${firstArg.toLowerCase()}`, "detected");
            else apiFetches.push(`/functions/v1/${firstArg}`);
          }
        }

        // UI tRPC client: trpc.search.products.useQuery(...) / .useMutation(...)
        if (methodName === "useQuery" || methodName === "useMutation" || methodName === "useInfiniteQuery") {
          const chain = getMemberChain(obj);
          if (chain.length >= 2 && (chain[0] === "trpc" || chain[0] === "api")) {
            const procName = chain[chain.length - 1];
            apiFetches.push(`/trpc/${procName}`);
          }
        }

        // Fastify object-form route: fastify.route({ method: "GET", url: "/api/..." })
        if (methodName === "route" && args.length === 1 && (args[0] as AstNode)?.type === "ObjectExpression") {
          const cfg = args[0] as AstNode;
          let routeMethod = "API";
          let routeUrl: string | null = null;
          for (const p of (cfg.properties as AstNode[]) ?? []) {
            if (p.type !== "Property") continue;
            const k = getPropertyKeyName(p);
            if (k === "method") {
              const mv = getStringLiteral(p.value);
              if (mv) routeMethod = mv.toUpperCase();
            } else if (k === "url" || k === "path") {
              routeUrl = getStringLiteral(p.value);
            }
          }
          if (routeUrl && routeUrl.startsWith("/")) {
            apiEndpoints.push({ method: routeMethod, routePath: routeUrl, hint: "fastify" });
          }
        }

        // Express / Fastify / Hono route registration or mount: app.get("/api/search", ...), app.use("/api/users", router), app.route("/prefix", subRouter)
        if (methodName && HTTP_METHODS.has(methodName.toLowerCase()) && args.length >= 2) {
          const objName = obj?.type === "Identifier" && typeof obj.name === "string" ? obj.name.toLowerCase() : "";
          const routeArg = getStringLiteral(args[0]);
          if (
            routeArg &&
            routeArg.startsWith("/") &&
            (objName.includes("app") ||
              objName.includes("router") ||
              objName.includes("server") ||
              objName.includes("api") ||
              objName.includes("hono") ||
              objName.includes("fastify"))
          ) {
            const ml = methodName.toLowerCase();
            const labelMethod = ml === "use" || ml === "route" ? "API" : methodName.toUpperCase();
            apiEndpoints.push({ method: labelMethod, routePath: routeArg });
          }
        }

        // axios.get("/api/...") / apiClient.post("/api/...")
        if (methodName && HTTP_METHODS.has(methodName.toLowerCase()) && args.length >= 1) {
          const objName = obj?.type === "Identifier" && typeof obj.name === "string" ? obj.name.toLowerCase() : "";
          const urlArg = getStringLiteral(args[0]);
          if (
            urlArg &&
            (urlArg.startsWith("/api") || urlArg.includes("/api/")) &&
            (objName === "axios" || objName === "client" || objName === "http" || objName === "apiclient" || objName === "api")
          ) {
            apiFetches.push(urlArg.split("?")[0]);
          }
        }

        // Prisma / ORM call: prisma.product.findMany(...) or ctx.db.product.findMany(...)
        if (methodName && DB_ORM_METHODS.has(methodName)) {
          if (obj?.type === "MemberExpression") {
            const rootObj = obj.object as AstNode | undefined;
            const modelProp = obj.property as AstNode | undefined;
            const rootId = rootObj?.type === "MemberExpression" ? (rootObj.property as AstNode | undefined) : rootObj;
            const rootName = rootId?.type === "Identifier" && typeof rootId.name === "string" ? rootId.name.toLowerCase() : "";
            const modelName = modelProp?.type === "Identifier" && typeof modelProp.name === "string" ? modelProp.name : null;
            if (modelName && (rootName.includes("prisma") || rootName === "db" || rootName.includes("orm"))) {
              dbModelsTouched.add(modelName);
            }
          }
        }
      }
    }
  });

  // Next.js App/Pages API route handlers
  const nextApiRoute = inferNextApiRoute(filePath);
  if (nextApiRoute) {
    const handlers = exportedNames.filter((name) => NEXT_ROUTE_HANDLERS.has(name));
    if (handlers.length > 0) {
      for (const method of handlers) {
        apiEndpoints.push({ method, routePath: nextApiRoute });
      }
    } else {
      apiEndpoints.push({ method: "API", routePath: nextApiRoute });
    }
  }

  // Supabase edge functions are published under their folder name
  const edgeFunction = filePath.replace(/\\/g, "/").match(/(?:^|\/)supabase\/functions\/([^/_][^/]*)\/index\.[jt]s$/)?.[1];
  if (edgeFunction) apiEndpoints.push({ method: "API", routePath: `/functions/v1/${edgeFunction}`, hint: "supabase" });

  // A screen or middleware that looks at the address is only reacting to it, not serving it
  if (!hasJsx && !hasUseClient && !isMiddleware) apiEndpoints.push(...narrowRawRoutes(rawRoutes));

  // Next.js middleware / proxy
  if (isMiddleware && apiEndpoints.length === 0) {
    apiEndpoints.push({
      method: "MW",
      routePath: "/*",
      idOverride: `api:MW:${filePath}`,
      hint: "middleware",
    });
  }

  // Register Drizzle tables directly as DB nodes AND Data Model entities
  for (const tbl of drizzleTables) {
    const id = `db:${tbl.name.toLowerCase()}`;
    nodes.push({
      id,
      kind: "db",
      technicalName: tbl.name,
      filePath,
      evidence: "detected",
      hints: ["table", tbl.name],
    });
    entities.push({
      id,
      name: tbl.name,
      filePath,
      fields: tbl.fields,
      relations: [],
    });
  }

  const keepImport = (imp: string) => {
    if (imp.startsWith(".") || imp.startsWith("@/") || imp.startsWith("~/") || imp.startsWith("#/")) {
      return true;
    }
    if (workspacePrefixes && workspacePrefixes.size > 0) {
      for (const pkg of workspacePrefixes) {
        if (imp === pkg || imp.startsWith(pkg + "/")) return true;
      }
    }
    return false;
  };

  // Deduplicate API endpoints by ID
  const seenApiIds = new Set<string>();
  const uniqueEndpoints = apiEndpoints.filter((ep) => {
    const id = ep.idOverride ?? `api:${ep.method}:${ep.routePath}`;
    if (seenApiIds.has(id)) return false;
    seenApiIds.add(id);
    return true;
  });

  if (uniqueEndpoints.length > 0) {
    for (const ep of uniqueEndpoints) {
      const nodeId = ep.idOverride ?? `api:${ep.method}:${ep.routePath}`;
      const hints = [ep.method, ep.routePath, ...exportedNames];
      if (ep.hint) hints.push(ep.hint);
      if (hasGqlTemplate) hints.push("graphql");
      nodes.push({
        id: nodeId,
        kind: "api",
        technicalName: ep.method === "MW" ? "Middleware" : `${ep.method} ${ep.routePath}`,
        filePath,
        routePath: ep.routePath,
        evidence: "detected",
        hints,
      });
      for (const imp of imports) {
        if (keepImport(imp)) {
          links.push({ fromNodeId: nodeId, targetSpecifier: imp, evidence: "detected" });
        }
      }
      for (const url of apiFetches) {
        links.push({ fromNodeId: nodeId, targetRoute: url, label: "calls", evidence: "detected" });
      }
      for (const model of dbModelsTouched) {
        links.push({ fromNodeId: nodeId, targetModel: model.toLowerCase(), label: "queries", evidence: "detected" });
      }
      for (const [targetKey, evidence] of targetKeys) {
        links.push({ fromNodeId: nodeId, targetKey, label: "calls", evidence });
      }
    }
  } else if (drizzleTables.length === 0) {
    const frontendRoute = inferFrontendRoute(filePath);
    if (frontendRoute) discoveredRoutes.push(frontendRoute);
    for (const r of routerPaths) discoveredRoutes.push(r);

    const kind = classifyJsFileKind(filePath, hasJsx, false, hasServerActions, hasTrpc, isMiddleware, hasUseClient, {
      // Code for Node that mentions `document` hands it to a browser it controls
      rendersDom: rendersDom && !imports.some((imp) => imp.startsWith("node:")),
      storesData,
    });
    const primaryName = choosePrimaryName(filePath, exported);
    const nodeId = `${kind}:${filePath}`;
    nodes.push({
      id: nodeId,
      kind,
      technicalName: primaryName,
      filePath,
      routePath: frontendRoute,
      evidence: "detected",
      hints: [
        primaryName,
        ...(hasUseClient ? ["client-component"] : []),
        ...(hasServerActions ? ["server-action"] : []),
        ...(hasTrpc ? ["trpc"] : []),
        ...(hasGqlTemplate ? ["graphql"] : []),
        ...exportedNames.slice(0, 4),
      ],
    });

    for (const imp of imports) {
      if (keepImport(imp)) {
        links.push({ fromNodeId: nodeId, targetSpecifier: imp, evidence: "detected" });
      }
    }
    for (const url of apiFetches) {
      links.push({ fromNodeId: nodeId, targetRoute: url, label: "calls", evidence: "detected" });
    }
    for (const model of dbModelsTouched) {
      links.push({ fromNodeId: nodeId, targetModel: model.toLowerCase(), label: "queries", evidence: "detected" });
    }
    for (const [targetKey, evidence] of targetKeys) {
      links.push({ fromNodeId: nodeId, targetKey, label: "calls", evidence });
    }
  }

  return {
    filePath,
    parseError: false,
    nodes,
    links,
    entities,
    imports,
    discoveredRoutes: Array.from(new Set(discoveredRoutes)),
    provides: callables.map((name) => ({ key: `callable:${name}`, nodeId: `api:API:/${name}` })),
  };
}
