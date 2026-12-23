import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RepoAnalyzer } from "../src/server/analyzer/index.js";
import { selectActiveFeatureSlice } from "../src/server/analyzer/slicer.js";

const tempDirs: string[] = [];

function createTempRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sideview-analyzer-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("RepoAnalyzer + ActiveFeatureSlicer", () => {
  it("extracts full-stack UI -> API -> Logic -> DB flow from TS/React/Express/Prisma", () => {
    const repo = createTempRepo({
      "prisma/schema.prisma": `
        model Product {
          id    String @id
          title String
        }
      `,
      "src/services/searchRanker.ts": `
        export async function rankProducts(prisma: any, q: string) {
          return prisma.product.findMany({ where: { title: q } });
        }
      `,
      "src/api/search.ts": `
        import { rankProducts } from "../services/searchRanker";
        export function registerSearch(app: any, prisma: any) {
          app.get("/api/search", async (req: any, res: any) => {
            const rows = await rankProducts(prisma, req.query.q);
            res.json(rows);
          });
        }
      `,
      "src/pages/Search.tsx": `
        export function SearchPage() {
          const run = () => fetch("/api/search?q=headphones");
          return <main><button onClick={run}>Search</button></main>;
        }
      `,
    });

    const analyzer = new RepoAnalyzer(repo);
    const snapshot = analyzer.indexAll();

    expect(snapshot.discoveredRoutes).toContain("/search");
    expect(snapshot.nodes.has("db:product")).toBe(true);
    expect(snapshot.nodes.has("api:GET:/api/search")).toBe(true);
    expect(snapshot.nodes.has("logic:src/services/searchRanker.ts")).toBe(true);
    expect(snapshot.nodes.has("ui:src/pages/Search.tsx")).toBe(true);

    const edgeKeys = snapshot.edges.map((e) => e.id);
    expect(edgeKeys).toContain("ui:src/pages/Search.tsx->api:GET:/api/search");
    expect(edgeKeys).toContain("api:GET:/api/search->logic:src/services/searchRanker.ts");
    expect(edgeKeys).toContain("logic:src/services/searchRanker.ts->db:product");

    const slice = selectActiveFeatureSlice(snapshot, { maxNodes: 6 });
    expect(slice.nodes.map((n) => n.kind)).toEqual(["ui", "api", "logic", "db"]);
  });

  it("preserves last valid nodes and flags parseError during broken mid-edit saves", () => {
    const repo = createTempRepo({
      "src/services/auth.ts": `export function verifySession(token: string) { return Boolean(token); }`,
    });

    const analyzer = new RepoAnalyzer(repo);
    const initial = analyzer.indexAll();
    expect(initial.nodes.has("logic:src/services/auth.ts")).toBe(true);
    expect(initial.parseErrorFiles.size).toBe(0);

    // Simulate agent saving incomplete code with a syntax error
    const target = path.join(repo, "src/services/auth.ts");
    fs.writeFileSync(target, "export function verifySession(token: { broken!!!", "utf8");

    const afterBroken = analyzer.applyBatch([
      { relativePath: "src/services/auth.ts", absolutePath: target, kind: "update", timestamp: Date.now() },
    ]);

    expect(afterBroken.nodes.has("logic:src/services/auth.ts")).toBe(true);
    expect(afterBroken.nodes.get("logic:src/services/auth.ts")?.hasParseError).toBe(true);
    expect(afterBroken.parseErrorFiles.has("src/services/auth.ts")).toBe(true);
  });

  it("slices large repos cleanly to <= maxNodes around recently changed files", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 20; i++) {
      files[`src/services/util${i}.ts`] = `export const fn${i} = () => ${i};`;
    }
    const repo = createTempRepo(files);
    const analyzer = new RepoAnalyzer(repo);
    analyzer.indexAll();

    const target = path.join(repo, "src/services/util7.ts");
    fs.writeFileSync(target, "export const fn7 = () => 777;", "utf8");
    const snap = analyzer.applyBatch([
      { relativePath: "src/services/util7.ts", absolutePath: target, kind: "update", timestamp: Date.now() },
    ]);

    const slice = selectActiveFeatureSlice(snap, { maxNodes: 5 });
    expect(slice.nodes.length).toBeLessThanOrEqual(5);
    expect(slice.nodes.some((n) => n.filePath === "src/services/util7.ts")).toBe(true);
  });

  it("supports Python FastAPI routes and SQL tables via generic analyzer", () => {
    const repo = createTempRepo({
      "db/init.sql": `CREATE TABLE IF NOT EXISTS orders (id INT PRIMARY KEY, total INT);`,
      "api/orders.py": `
@app.get("/api/orders")
def list_orders():
    return []
      `,
    });

    const analyzer = new RepoAnalyzer(repo);
    const snapshot = analyzer.indexAll();

    expect(snapshot.nodes.has("db:orders")).toBe(true);
    expect(snapshot.nodes.has("api:GET:/api/orders")).toBe(true);
    expect(snapshot.entities.some((e) => e.id === "db:orders" && e.fields.length === 2)).toBe(true);
  });

  it("resolves tsconfig @/ path aliases and extracts Prisma models + relations + Go/Rust routes", () => {
    const repo = createTempRepo({
      "tsconfig.json": JSON.stringify({
        compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } },
      }),
      "prisma/schema.prisma": `
        model Category {
          id       String    @id
          name     String
          products Product[]
        }
        model Product {
          id         String   @id
          title      String
          category   Category @relation(fields: [categoryId], references: [id])
          categoryId String
        }
      `,
      "src/services/ranker.ts": `export const rank = (prisma: any) => prisma.product.findMany();`,
      "src/api/search.ts": `
        import { rank } from "@/services/ranker";
        export function wire(app: any) {
          app.get("/api/search", () => rank({}));
        }
      `,
      "backend/server.go": `
        package main
        func routes(r any) { r.GET("/api/health", ok) }
      `,
      "backend/service.rs": `
        fn routes(app: Router) { app.route("/api/metrics", get(metrics)); }
      `,
    });

    const analyzer = new RepoAnalyzer(repo);
    const snapshot = analyzer.indexAll();

    expect(snapshot.edges.some((e) => e.id === "api:GET:/api/search->logic:src/services/ranker.ts")).toBe(true);
    expect(snapshot.nodes.has("api:API:/api/health")).toBe(true);
    expect(snapshot.nodes.has("api:API:/api/metrics")).toBe(true);

    const productEntity = snapshot.entities.find((e) => e.id === "db:product");
    expect(productEntity).toBeDefined();
    expect(productEntity?.fields.some((f) => f.name === "title")).toBe(true);
    expect(productEntity?.relations.some((r) => r.target === "Category")).toBe(true);
  });
});
