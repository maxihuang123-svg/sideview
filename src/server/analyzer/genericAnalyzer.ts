import path from "node:path";
import type { DataField } from "../../shared/types.js";
import { analyzeNativeFile } from "./nativeAnalyzer.js";
import {
  asRelativeSpecifier,
  friendlyFieldName,
  type ExtractedEntity,
  type ExtractedLink,
  type ExtractedNode,
  type FileAnalysisResult,
  type ProvidedKey,
} from "./tsAnalyzer.js";

const PRISMA_SCALARS = new Set([
  "String",
  "Int",
  "BigInt",
  "Float",
  "Decimal",
  "Boolean",
  "DateTime",
  "Json",
  "Bytes",
]);

const GQL_SCALARS = new Set(["String", "Int", "Float", "Boolean", "ID"]);

function parsePrismaEntities(filePath: string, source: string): ExtractedEntity[] {
  const entities: ExtractedEntity[] = [];
  const modelRe = /^\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([^}]*)\}/gm;
  for (const match of source.matchAll(modelRe)) {
    const name = match[1];
    const body = match[2];
    const fields: DataField[] = [];
    const relations: Array<{ field: string; target: string; targetId: string }> = [];

    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("@@")) continue;
      const fieldMatch = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\]|\?)?(.*)$/);
      if (!fieldMatch) continue;
      const [, fieldName, rawType, suffix, rest] = fieldMatch;
      const isKey = rest.includes("@id") || fieldName.toLowerCase() === "id";
      const isRelation = !PRISMA_SCALARS.has(rawType);

      if (isRelation) {
        relations.push({
          field: fieldName,
          target: rawType,
          targetId: `db:${rawType.toLowerCase()}`,
        });
      }

      fields.push({
        name: fieldName,
        friendlyName: friendlyFieldName(fieldName),
        type: `${rawType}${suffix ?? ""}`,
        isKey,
        isRelation,
        targetModel: isRelation ? rawType : undefined,
      });
    }

    entities.push({
      id: `db:${name.toLowerCase()}`,
      name,
      filePath,
      fields: fields.slice(0, 12),
      relations,
    });
  }
  return entities;
}

/** A table name, with or without its schema: users, public.users, "public"."users" */
const SQL_NAME = String.raw`(?:["\x60]?\w+["\x60]?\s*\.\s*)?["\x60]?([A-Za-z_]\w*)["\x60]?`;
const SQL_CREATE_TABLE = String.raw`CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${SQL_NAME}`;
const SQL_FOREIGN_KEY = new RegExp(String.raw`FOREIGN\s+KEY\s*\(["\x60]?(\w+)["\x60]?\)\s*REFERENCES\s+${SQL_NAME}`, "i");
const SQL_REFERENCES = new RegExp(String.raw`REFERENCES\s+${SQL_NAME}`, "i");

function parseSqlEntities(filePath: string, source: string): ExtractedEntity[] {
  const entities: ExtractedEntity[] = [];
  const tableRe = new RegExp(String.raw`${SQL_CREATE_TABLE}\s*\(([\s\S]*?)\);`, "gi");
  for (const match of source.matchAll(tableRe)) {
    const name = match[1];
    const body = match[2];
    const fields: DataField[] = [];
    const relations: Array<{ field: string; target: string; targetId: string }> = [];

    for (const rawLine of body.split(",")) {
      const line = rawLine.trim();
      if (!line || /^(?:PRIMARY|FOREIGN|UNIQUE|CONSTRAINT|CHECK|INDEX|KEY)\b/i.test(line)) {
        const fk = line.match(SQL_FOREIGN_KEY);
        if (fk) {
          relations.push({ field: fk[1], target: fk[2], targetId: `db:${fk[2].toLowerCase()}` });
        }
        continue;
      }
      const col = line.match(/^["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s+([A-Za-z0-9_()]+)/);
      if (!col) continue;
      const [, colName, colType] = col;
      const ref = line.match(SQL_REFERENCES);
      if (ref) {
        relations.push({ field: colName, target: ref[1], targetId: `db:${ref[1].toLowerCase()}` });
      }
      fields.push({
        name: colName,
        friendlyName: friendlyFieldName(colName),
        type: colType.toLowerCase(),
        isKey: /PRIMARY\s+KEY/i.test(line) || colName.toLowerCase() === "id",
        isRelation: Boolean(ref),
        targetModel: ref ? ref[1] : undefined,
      });
    }

    entities.push({
      id: `db:${name.toLowerCase()}`,
      name,
      filePath,
      fields: fields.slice(0, 12),
      relations,
    });
  }
  return entities;
}

function parseGraphqlFile(filePath: string, source: string): { nodes: ExtractedNode[]; entities: ExtractedEntity[] } {
  const nodes: ExtractedNode[] = [];
  const entities: ExtractedEntity[] = [];
  const typeRe = /^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)[^{]*\{([^}]*)\}/gm;
  for (const match of source.matchAll(typeRe)) {
    const typeName = match[1];
    const body = match[2];

    if (typeName === "Query" || typeName === "Mutation" || typeName === "Subscription") {
      for (const rawLine of body.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const fieldMatch = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*:/);
        if (!fieldMatch) continue;
        const fieldName = fieldMatch[1];
        nodes.push({
          id: `api:GQL:${fieldName}`,
          kind: "api",
          technicalName: `GQL ${fieldName}`,
          filePath,
          routePath: `/graphql/${fieldName}`,
          evidence: "detected",
          hints: ["graphql", typeName.toLowerCase(), fieldName],
        });
      }
      continue;
    }

    const fields: DataField[] = [];
    const relations: Array<{ field: string; target: string; targetId: string }> = [];
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const fm = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*:\s*\[?([A-Za-z_][A-Za-z0-9_]*)\]?[!]?/);
      if (!fm) continue;
      const [, fieldName, fieldType] = fm;
      const isRelation = !GQL_SCALARS.has(fieldType);
      const isKey = fieldName === "id" || fieldType === "ID";
      if (isRelation) {
        relations.push({ field: fieldName, target: fieldType, targetId: `db:${fieldType.toLowerCase()}` });
      }
      fields.push({
        name: fieldName,
        friendlyName: friendlyFieldName(fieldName),
        type: fieldType,
        isKey,
        isRelation,
        targetModel: isRelation ? fieldType : undefined,
      });
    }

    const id = `db:${typeName.toLowerCase()}`;
    entities.push({ id, name: typeName, filePath, fields: fields.slice(0, 12), relations });
    nodes.push({
      id,
      kind: "db",
      technicalName: typeName,
      filePath,
      evidence: "detected",
      hints: ["graphql", "type", typeName],
    });
  }
  return { nodes, entities };
}

function parsePythonFile(filePath: string, source: string): {
  nodes: ExtractedNode[];
  links: ExtractedLink[];
  entities: ExtractedEntity[];
  imports: string[];
} {
  const nodes: ExtractedNode[] = [];
  const links: ExtractedLink[] = [];
  const entities: ExtractedEntity[] = [];
  const imports: string[] = [];

  // Extract local Python imports: `from .foo import bar`, `from . import views`, `from app.x import (y, z)`, `import app.models.z`
  for (const m of source.matchAll(/^\s*from\s+([A-Za-z0-9_.]+)\s+import\s+(?:\(([^)]*)\)|([^\n#]+))/gm)) {
    const mod = m[1];
    imports.push(`py:${mod}`);
    const importedNames = (m[2] ?? m[3])
      .replace(/#.*$/gm, "")
      .split(",")
      .map((s) => s.trim().split(/\s+as\s+/)[0].trim());
    for (const nm of importedNames) {
      // "from . import views" means the sibling ".views"; an extra dot would point one folder too high
      if (/^\w+$/.test(nm)) imports.push(`py:${mod}${mod.endsWith(".") ? "" : "."}${nm}`);
    }
  }
  for (const m of source.matchAll(/^\s*import\s+([A-Za-z0-9_.]+)/gm)) {
    imports.push(`py:${m[1]}`);
  }

  // SQLAlchemy models: `class User(Base):`
  const classMatches = Array.from(source.matchAll(/^class\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*(?:Base|Model)[^)]*)\)\s*:/gm));
  for (let i = 0; i < classMatches.length; i++) {
    const cm = classMatches[i];
    const className = cm[1];
    const startIdx = cm.index ?? 0;
    const endIdx = i + 1 < classMatches.length ? classMatches[i + 1].index ?? source.length : source.length;
    const block = source.slice(startIdx, endIdx).split(/\n(?=\S)/)[0] ?? source.slice(startIdx, endIdx);

    const tblMatch = block.match(/__tablename__\s*=\s*["']([^"']+)["']/);
    const entityName = tblMatch ? tblMatch[1] : className;
    const fields: DataField[] = [];
    const relations: Array<{ field: string; target: string; targetId: string }> = [];

    // Arguments may contain calls of their own, such as String(255) or ForeignKey("users.id")
    for (const col of block.matchAll(
      /^\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]+)?=\s*(?:Column|mapped_column)\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/gm
    )) {
      const colName = col[1];
      const argsStr = col[2];
      const fk = argsStr.match(/ForeignKey\(\s*["']([A-Za-z0-9_]+)\.[^"']+["']\s*\)/);
      const typeMatch = argsStr.match(/\b(Integer|String|Text|Boolean|Float|DateTime|UUID|JSON|Numeric)\b/);
      if (fk) {
        relations.push({ field: colName, target: fk[1], targetId: `db:${fk[1].toLowerCase()}` });
      }
      fields.push({
        name: colName,
        friendlyName: friendlyFieldName(colName),
        type: typeMatch ? typeMatch[1].toLowerCase() : "any",
        isKey: argsStr.includes("primary_key=True") || colName === "id",
        isRelation: Boolean(fk),
        targetModel: fk ? fk[1] : undefined,
      });
    }

    // "Base" itself and Pydantic request schemas share the class syntax but are not stored anywhere
    const isDjangoModel = /\bmodels\.Model\b/.test(cm[2]);
    if (!tblMatch && !isDjangoModel && fields.length === 0) continue;

    const id = `db:${entityName.toLowerCase()}`;
    entities.push({ id, name: entityName, filePath, fields: fields.slice(0, 12), relations });
    nodes.push({
      id,
      kind: "db",
      technicalName: entityName,
      filePath,
      evidence: "detected",
      hints: ["python", "sqlalchemy", className, entityName],
    });
  }

  // FastAPI `@router.get("/x")` and Flask `@admin_bp.route("/x", methods=["POST"])`, whatever the object is called
  const pyRoutes = source.matchAll(/@\w+\.(get|post|put|patch|delete|route)\(\s*["'](\/[^"']*)["']([^)\n]*)/gi);
  let foundRoute = false;
  for (const match of pyRoutes) {
    foundRoute = true;
    const flaskMethod = match[3].match(/methods\s*=\s*[[(]\s*["'](\w+)["']/)?.[1] ?? "GET";
    const method = (match[1].toLowerCase() === "route" ? flaskMethod : match[1]).toUpperCase();
    const routePath = match[2];
    const id = `api:${method}:${routePath}`;
    nodes.push({
      id,
      kind: "api",
      technicalName: `${method} ${routePath}`,
      filePath,
      routePath,
      evidence: "detected",
      hints: ["python", method, routePath],
    });
    for (const imp of imports) {
      links.push({ fromNodeId: id, targetSpecifier: imp, evidence: "detected" });
    }
  }

  // Django path("route/", view)
  for (const m of source.matchAll(/\b(?:path|re_path)\(\s*["']([^"']+)["']\s*,/g)) {
    foundRoute = true;
    const rawRoute = m[1].startsWith("/") ? m[1] : "/" + m[1];
    const id = `api:GET:${rawRoute}`;
    nodes.push({
      id,
      kind: "api",
      technicalName: `GET ${rawRoute}`,
      filePath,
      routePath: rawRoute,
      evidence: "detected",
      hints: ["python", "django", rawRoute],
    });
    for (const imp of imports) {
      links.push({ fromNodeId: id, targetSpecifier: imp, evidence: "detected" });
    }
  }

  if (!foundRoute && entities.length === 0) {
    const base = path.basename(filePath, ".py");
    const lower = filePath.toLowerCase();
    const kind = lower.includes("model") || lower.includes("schema") || lower.includes("db") ? "db" : "logic";
    const id = `${kind}:${filePath}`;
    nodes.push({
      id,
      kind,
      technicalName: base,
      filePath,
      evidence: "detected",
      hints: ["python", base],
    });
    for (const imp of imports) {
      links.push({ fromNodeId: id, targetSpecifier: imp, evidence: "detected" });
    }
  } else if (entities.length > 0 && !foundRoute) {
    for (const ent of entities) {
      for (const rel of ent.relations) {
        links.push({ fromNodeId: ent.id, targetModel: rel.target.toLowerCase(), label: "relates", evidence: "detected" });
      }
    }
  }

  return { nodes, links, entities, imports };
}

function parseGoFile(filePath: string, source: string): {
  nodes: ExtractedNode[];
  links: ExtractedLink[];
  entities: ExtractedEntity[];
  imports: string[];
} {
  const nodes: ExtractedNode[] = [];
  const links: ExtractedLink[] = [];
  const entities: ExtractedEntity[] = [];
  const imports: string[] = [];

  // Parse single-line and block Go imports
  const blockImports = source.matchAll(/import\s*\(([\s\S]*?)\)/g);
  for (const bm of blockImports) {
    for (const lm of bm[1].matchAll(/["`]([^"`]+)["`]/g)) {
      imports.push(`go:${lm[1]}`);
    }
  }
  for (const sm of source.matchAll(/^\s*import\s+(?:[A-Za-z_][A-Za-z0-9_]*\s+)?["`]([^"`]+)["`]/gm)) {
    imports.push(`go:${sm[1]}`);
  }

  // Go struct models with `gorm:` or `db:` tags
  for (const sm of source.matchAll(/type\s+([A-Z][A-Za-z0-9_]*)\s+struct\s*\{([^}]*)\}/g)) {
    const structName = sm[1];
    const body = sm[2];
    if (!/\b(?:gorm|db):/.test(body)) continue;
    const fields: DataField[] = [];
    for (const line of body.split(/\r?\n/)) {
      const fm = line.trim().match(/^([A-Z][A-Za-z0-9_]*)\s+([*[\]A-Za-z0-9_.]+)\s+`[^`]*(?:gorm|db):"([^"]*)"/);
      if (!fm) continue;
      const [, fieldName, fieldType, tagVal] = fm;
      fields.push({
        name: fieldName,
        friendlyName: friendlyFieldName(fieldName),
        type: fieldType,
        isKey: fieldName === "ID" || tagVal.includes("primaryKey"),
      });
    }
    const id = `db:${structName.toLowerCase()}`;
    entities.push({ id, name: structName, filePath, fields: fields.slice(0, 12), relations: [] });
    nodes.push({
      id,
      kind: "db",
      technicalName: structName,
      filePath,
      evidence: "detected",
      hints: ["go", "model", structName],
    });
  }

  // Routes: net/http, Gin, Chi, Echo
  const goRoutes = source.matchAll(
    /\.(?:HandleFunc|Handle|Route|GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete)\(\s*["`]([^"`]+)["`]/g
  );
  let foundRoute = false;
  for (const m of goRoutes) {
    const routePath = m[1];
    if (!routePath.startsWith("/")) continue;
    foundRoute = true;
    const id = `api:API:${routePath}`;
    nodes.push({
      id,
      kind: "api",
      technicalName: `API ${routePath}`,
      filePath,
      routePath,
      evidence: "detected",
      hints: ["go", routePath],
    });
    for (const imp of imports) {
      links.push({ fromNodeId: id, targetSpecifier: imp, evidence: "detected" });
    }
  }

  if (!foundRoute && entities.length === 0) {
    const base = path.basename(filePath, ".go");
    const lower = filePath.toLowerCase();
    const kind =
      lower.includes("handler") || lower.includes("route") || lower.includes("api")
        ? "api"
        : lower.includes("db") || lower.includes("store") || lower.includes("repo") || lower.includes("model")
          ? "db"
          : "logic";
    const id = `${kind}:${filePath}`;
    nodes.push({
      id,
      kind,
      technicalName: base,
      filePath,
      evidence: "detected",
      hints: ["go", base],
    });
    for (const imp of imports) {
      links.push({ fromNodeId: id, targetSpecifier: imp, evidence: "detected" });
    }
  }

  return { nodes, links, entities, imports };
}

function parseRustFile(filePath: string, source: string): {
  nodes: ExtractedNode[];
  links: ExtractedLink[];
  imports: string[];
} {
  const nodes: ExtractedNode[] = [];
  const links: ExtractedLink[] = [];
  const imports: string[] = [];

  for (const m of source.matchAll(/^\s*(?:pub\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/gm)) {
    imports.push(`rs:mod:${m[1]}`);
  }
  for (const m of source.matchAll(/^\s*(?:pub\s+)?use\s+crate::([A-Za-z0-9_:]+)/gm)) {
    imports.push(`rs:crate:${m[1]}`);
  }

  const rsRoutes = source.matchAll(/(?:\.route\(\s*"([^"]+)"|#\[(?:get|post|put|patch|delete)\(\s*"([^"]+)"\s*\)\])/gi);
  let foundRoute = false;
  for (const m of rsRoutes) {
    const routePath = m[1] || m[2];
    if (!routePath || !routePath.startsWith("/")) continue;
    foundRoute = true;
    const id = `api:API:${routePath}`;
    nodes.push({
      id,
      kind: "api",
      technicalName: `API ${routePath}`,
      filePath,
      routePath,
      evidence: "detected",
      hints: ["rust", routePath],
    });
    for (const imp of imports) {
      links.push({ fromNodeId: id, targetSpecifier: imp, evidence: "detected" });
    }
  }

  if (!foundRoute) {
    const base = path.basename(filePath, ".rs");
    const lower = filePath.toLowerCase();
    const kind =
      lower.includes("handler") || lower.includes("route") || lower.includes("api")
        ? "api"
        : lower.includes("db") || lower.includes("store") || lower.includes("repo") || lower.includes("model")
          ? "db"
          : "logic";
    const id = `${kind}:${filePath}`;
    nodes.push({
      id,
      kind,
      technicalName: base,
      filePath,
      evidence: "detected",
      hints: ["rust", base],
    });
    for (const imp of imports) {
      links.push({ fromNodeId: id, targetSpecifier: imp, evidence: "detected" });
    }
  }

  return { nodes, links, imports };
}

/**
 * Multi-language structural analyzer for Prisma, SQL, GraphQL, CSS/styles,
 * HTML, Swift, Kotlin, Python (FastAPI/Flask/Django/SQLAlchemy), Go (net/http/Gin/Chi/Echo/GORM), and Rust (Axum/Actix).
 */
export function analyzeGenericFile(filePath: string, source: string): FileAnalysisResult {
  const ext = path.extname(filePath).toLowerCase();
  const nodes: ExtractedNode[] = [];
  const links: ExtractedLink[] = [];
  const entities: ExtractedEntity[] = [];
  const imports: string[] = [];
  const discoveredRoutes: string[] = [];

  if (ext === ".prisma") {
    const parsed = parsePrismaEntities(filePath, source);
    for (const ent of parsed) {
      entities.push(ent);
      nodes.push({
        id: ent.id,
        kind: "db",
        technicalName: ent.name,
        filePath,
        evidence: "detected",
        hints: ["prisma", "model", ent.name],
      });
    }
    return { filePath, parseError: false, nodes, links, entities, imports, discoveredRoutes };
  }

  if (ext === ".swift" || ext === ".kt") return analyzeNativeFile(filePath, source);

  if (ext === ".sql") {
    const sql = source.replace(/--.*$/gm, "");
    const parsed = parseSqlEntities(filePath, sql);
    for (const ent of parsed) {
      entities.push(ent);
      nodes.push({
        id: ent.id,
        kind: "db",
        technicalName: ent.name,
        filePath,
        evidence: "detected",
        hints: ["sql", "table", ent.name],
      });
    }
    if (nodes.length === 0) {
      const tableMatches = sql.matchAll(new RegExp(SQL_CREATE_TABLE, "gi"));
      for (const m of tableMatches) {
        nodes.push({
          id: `db:${m[1].toLowerCase()}`,
          kind: "db",
          technicalName: m[1],
          filePath,
          evidence: "detected",
          hints: ["sql", "table", m[1]],
        });
      }
    }

    // Migrations often only add rules or functions; those still belong to the database
    if (nodes.length === 0 && /\b(?:CREATE|ALTER)\s+(?:OR\s+REPLACE\s+)?(?:TABLE|FUNCTION|VIEW|TRIGGER|POLICY|TYPE)\b/i.test(sql)) {
      const name = path.basename(filePath, ext).replace(/^[\d_-]+(?=\D)/, "");
      nodes.push({
        id: `db:${filePath}`,
        kind: "db",
        technicalName: name,
        filePath,
        evidence: "detected",
        hints: ["sql", "migration", name],
      });
    }
    // Supabase publishes functions of the public schema under their name
    const provides: ProvidedKey[] = [];
    if (nodes.length > 0) {
      for (const fn of sql.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+"?public"?\s*\.\s*"?(\w+)/gi)) {
        provides.push({ key: `rpc:${fn[1].toLowerCase()}`, nodeId: nodes[0].id });
      }
    }
    return { filePath, parseError: false, nodes, links, entities, imports, discoveredRoutes, provides };
  }

  if (ext === ".graphql" || ext === ".gql") {
    const parsed = parseGraphqlFile(filePath, source);
    return {
      filePath,
      parseError: false,
      nodes: parsed.nodes,
      links,
      entities: parsed.entities,
      imports,
      discoveredRoutes,
    };
  }

  if (ext === ".css" || ext === ".scss" || ext === ".sass") {
    const base = path.basename(filePath, ext);
    nodes.push({
      id: `style:${filePath}`,
      kind: "style",
      technicalName: base,
      filePath,
      evidence: "detected",
      hints: ["styles", base],
    });
    return { filePath, parseError: false, nodes, links, entities, imports, discoveredRoutes };
  }

  if (ext === ".html") {
    const base = path.basename(filePath, ext);
    const route = base === "index" ? "/" : `/${base}`;
    const id = `ui:${filePath}`;
    discoveredRoutes.push(route);
    const markup = source.replace(/<!--[\s\S]*?-->/g, "");
    for (const m of markup.matchAll(/<script\b[^>]*?\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) {
      const src = (m[1] ?? m[2] ?? m[3]).trim();
      // Libraries from another website are not part of this project
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) continue;
      const specifier = asRelativeSpecifier(src);
      imports.push(specifier);
      links.push({ fromNodeId: id, targetSpecifier: specifier, label: "loads", evidence: "detected" });
    }
    for (const m of markup.matchAll(/\bfetch\(\s*["'`](\/api\/[^"'`?$]*)/g)) {
      links.push({ fromNodeId: id, targetRoute: m[1], label: "calls", evidence: "detected" });
    }
    nodes.push({
      id,
      kind: "ui",
      technicalName: base,
      filePath,
      routePath: route,
      evidence: "detected",
      hints: ["html", base],
    });
    return { filePath, parseError: false, nodes, links, entities, imports, discoveredRoutes };
  }

  if (ext === ".py") {
    const parsed = parsePythonFile(filePath, source);
    return {
      filePath,
      parseError: false,
      nodes: parsed.nodes,
      links: parsed.links,
      entities: parsed.entities,
      imports: parsed.imports,
      discoveredRoutes,
    };
  }

  if (ext === ".go") {
    const parsed = parseGoFile(filePath, source);
    return {
      filePath,
      parseError: false,
      nodes: parsed.nodes,
      links: parsed.links,
      entities: parsed.entities,
      imports: parsed.imports,
      discoveredRoutes,
    };
  }

  if (ext === ".rs") {
    const parsed = parseRustFile(filePath, source);
    return {
      filePath,
      parseError: false,
      nodes: parsed.nodes,
      links: parsed.links,
      entities,
      imports: parsed.imports,
      discoveredRoutes,
    };
  }

  return { filePath, parseError: false, nodes, links, entities, imports, discoveredRoutes };
}
