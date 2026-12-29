import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { CompanionEngine } from "./engine.js";
import { serveShop } from "./demoShop.js";
import { internalPath } from "./projectPaths.js";

export interface DemoSession {
  rootDir: string;
  previewUrl: string;
  advance(): Promise<void>;
  restart(): Promise<void>;
  /** Wait for the first drawing before advertising the URL. No timer runs by default. */
  startLoop(engine: CompanionEngine, options?: { autoAdvance?: boolean }): Promise<void>;
  stop(): Promise<void>;
}

// The analyzer sees actual files. The small preview server is a separate, runnable stand-in.
const schema = `model Category {
  id       String    @id
  name     String
  products Product[]
}

model Product {
  id         String   @id
  title      String
  priceCents Int
  inStock    Boolean
  categoryId String
  category   Category @relation(fields: [categoryId], references: [id])
}`;

const ranker = `export async function rankProducts(
  prisma: Catalog, query: string
) {
  return prisma.product.findMany({
    where: {
      title: { contains: query }
    },
    orderBy: { title: "asc" }
  });
}`;

const inventory = `export function filterInStock(
  prisma: Catalog, ids: string[]
) {
  return prisma.product.findMany({
    where: { id: { in: ids }, inStock: true }
  });
}`;

const searchApi = `import { rankProducts } from "@/services/searchRanker";
import { filterInStock } from "@/services/inventoryCheck";

export function register(app: App, db: Catalog) {
  app.get("/api/search", async (req, res) => {
    const query = String(req.query.q ?? "");
    const hits = await rankProducts(db, query);
    const ids = hits.map(item => item.id);
    const items = await filterInStock(db, ids);
    res.json({ items });
  });
}`;

const searchPage = `export function SearchPage() {
  async function search(q: string) {
    const term = encodeURIComponent(q);
    const res = await fetch(
      \`/api/search?q=\${term}\`
    );
    return res.json();
  }
  return <SearchBox onSearch={search} />;
}`;

const suggestionsApi = `import { rankProducts } from "@/services/searchRanker";

export function register(app: App, db: Catalog) {
  app.get("/api/suggestions", async (req, res) => {
    const query = String(req.query.q ?? "");
    const hits = await rankProducts(db, query);
    const top = hits.slice(0, 3);
    const titles = top.map(item => item.title);
    res.json({ titles });
  });
}`;

const withSuggestions = searchPage.replace(
  "  return <SearchBox onSearch={search} />;",
  `  async function suggest(q: string) {
    const term = encodeURIComponent(q);
    const res = await fetch(\`/api/suggestions?q=\${term}\`);
    return res.json();
  }
  return <SearchBox onSearch={search} onInput={suggest} />;`
);

const steps: Array<Record<string, string>> = [
  { "prisma/schema.prisma": schema },
  { "src/services/searchRanker.ts": ranker, "src/services/inventoryCheck.ts": inventory },
  { "src/api/search.ts": searchApi },
  { "src/pages/Search.tsx": searchPage, "src/styles/search.css": ".search-bar { border-radius: 12px; }" },
  {
    "src/api/suggestions.ts": suggestionsApi,
    "src/pages/Search.tsx": withSuggestions,
    "src/api/search.ts": searchApi.replace("{ items }", "{ items, total: items.length }"),
  },
];
const SAMPLES = [148, 124, 91, 58, 34];
const LAST = steps.length + 1;

export async function createLiveDemoSession(): Promise<DemoSession> {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "sideview-demo-storefront-"));
  let stage = 0;
  let engine: CompanionEngine | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let pending = Promise.resolve();
  const preview = http.createServer((req, res) => serveShop(req, res, stage));
  try {
    fs.writeFileSync(path.join(rootDir, "package.json"), JSON.stringify({ name: "sound-shop", displayName: "SoundShop" }));
    fs.writeFileSync(path.join(rootDir, "tsconfig.json"), JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } },
    }));
    await new Promise<void>((resolve, reject) => {
      preview.once("error", reject);
      preview.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    fs.rmSync(rootDir, { recursive: true, force: true });
    throw error;
  }
  const address = preview.address();
  if (!address || typeof address === "string") throw new Error("Missing demo preview port");
  const previewUrl = "http://127.0.0.1:" + address.port;

  function write(relativePath: string, content: string) {
    const absolutePath = internalPath(rootDir, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, content, "utf8");
    return { relativePath, absolutePath, kind: "update" as const, timestamp: Date.now() };
  }

  async function apply(index: number) {
    if (stopped || !engine) return;
    if (index === 1 && stage !== 0) {
      // Only remove the disposable shop's own directories.
      for (const dir of ["prisma", "src", "benchmarks", ".sideview-cache"]) {
        fs.rmSync(path.join(rootDir, dir), { recursive: true, force: true });
      }
    }
    stage = index;
    if (index === LAST) {
      const file = "benchmarks/search.bench.json";
      for (const value of SAMPLES) {
        const source = JSON.stringify({
          name: "Search response time", value, unit: "ms", samples: 100,
          variancePercent: 2.4, contextNote: "Synthetic search timings",
        }, null, 2);
        engine.beginDemoStep({ index, file, source });
        await engine.handleFileBatch([write(file, source)]);
      }
      return;
    }
    const entries = Object.entries(steps[index - 1]);
    const [file, source] = entries[0];
    engine.beginDemoStep({ index, file, source });
    await engine.handleFileBatch(entries.map(([name, text]) => write(name, text)));
  }

  // A double click or another tab cannot interleave two sets of fixture writes.
  function enqueue(restart: boolean) {
    const next = pending.then(() => apply(restart || stage === LAST ? 1 : stage + 1));
    pending = next.catch(() => {});
    return next;
  }

  return {
    rootDir,
    previewUrl,
    advance: () => enqueue(false),
    restart: () => enqueue(true),
    async startLoop(instance, { autoAdvance = false } = {}) {
      if (!instance.demoMode || instance.rootDir !== rootDir) throw new Error("Expected a disposable demo project");
      engine = instance;
      await enqueue(true);
      if (autoAdvance && !timer) {
        timer = setInterval(() => {
          if (!engine?.getState().control.pinned) void enqueue(false);
        }, 6500);
        timer.unref();
      }
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      await pending;
      await new Promise<void>((resolve) => preview.close(() => resolve()));
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}
