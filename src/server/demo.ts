import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { CompanionEngine } from "./engine.js";

export interface DemoSession {
  rootDir: string;
  previewUrl: string;
  advance(): Promise<void>;
  restart(): Promise<void>;
  /** Starts at the first step. With `autoAdvance: false` only `advance()` and `restart()` move the story on. */
  startLoop(engine: CompanionEngine, options?: { autoAdvance?: boolean }): void;
  stop(): Promise<void>;
}

/** Each step stands for one optimization the simulated agent tries; the first run is the baseline. */
const BENCHMARK_RUNS_MS = [148, 124, 91, 58, 34];
const BENCHMARK_RUN_GAP_MS = 90;

function renderStorefrontHtml(stage: number): string {
  const styled = stage >= 4;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>SoundShop · Search</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif;
    background: #0d1017;
    color: #f1f5f9;
    padding: 28px 32px;
  }
  .top { display: flex; align-items: center; justify-content: space-between; margin-bottom: 22px; }
  .brand { font-weight: 700; font-size: 18px; display: flex; align-items: center; gap: 10px; }
  .logo { width: 22px; height: 22px; border-radius: 6px; background: linear-gradient(135deg,#818cf8,#38bdf8); }
  .badge { font-size: 12px; color: #a5b4fc; background: rgba(129,140,248,.14); border: 1px solid rgba(129,140,248,.28); padding: 4px 10px; border-radius: 999px; }
  .search { width: 100%; height: 46px; border-radius: 10px; background: #161b26; border: 1px solid ${styled ? "rgba(129,140,248,.5)" : "rgba(255,255,255,.12)"}; color: #fff; font-size: 15px; padding: 0 16px; outline: none; margin-bottom: 16px; }
  .pills { display: flex; gap: 8px; margin-bottom: 22px; }
  .pill { font-size: 12px; padding: 5px 12px; border-radius: 999px; background: rgba(255,255,255,.05); color: #94a3b8; border: 1px solid rgba(255,255,255,.08); }
  .pill.on { background: rgba(129,140,248,.18); color: #c7d2fe; border-color: rgba(129,140,248,.35); }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 14px; }
  .card { background: rgba(255,255,255,.035); border: 1px solid rgba(255,255,255,.08); border-radius: 12px; padding: 14px; }
  .thumb { height: 78px; border-radius: 8px; display: flex; align-items: center; justify-content: center; font-size: 28px; margin-bottom: 12px; }
  .name { font-weight: 600; font-size: 14px; margin-bottom: 6px; }
  .meta { display: flex; justify-content: space-between; font-size: 13px; color: #94a3b8; }
  .price { color: #f8fafc; font-weight: 600; }
</style>
</head>
<body>
  <div class="top">
    <div class="brand"><span class="logo"></span>SoundShop</div>
    <span class="badge">${styled ? "Live search connected" : "Building UI…"}</span>
  </div>
  <input id="q" class="search" value="headphones" placeholder="Search audio gear…" />
  <div class="pills">
    <span class="pill on">Best match</span>
    <span class="pill">In stock</span>
    <span class="pill">Under $250</span>
  </div>
  <div class="grid" id="grid"></div>
<script>
  const items = [
    { name: "Studio Pro Headphones", price: "$249", rating: "4.9", bg: "linear-gradient(135deg,#1e293b,#312e81)", icon: "🎧", tags: "headphones studio audio" },
    { name: "AirPulse Earbuds", price: "$149", rating: "4.8", bg: "linear-gradient(135deg,#172554,#1e3a5f)", icon: "🎵", tags: "headphones earbuds audio" },
    { name: "Acoustic Open-Back", price: "$199", rating: "4.7", bg: "linear-gradient(135deg,#1e1b4b,#27272a)", icon: "🔊", tags: "headphones open audio" },
    { name: "Compact DAC Amp", price: "$129", rating: "4.9", bg: "linear-gradient(135deg,#0f2922,#1e293b)", icon: "⚡", tags: "dac amp audio desk" }
  ];
  const grid = document.getElementById("grid");
  const input = document.getElementById("q");
  function render() {
    const term = input.value.trim().toLowerCase();
    const list = items.filter(i => !term || i.name.toLowerCase().includes(term) || i.tags.includes(term));
    grid.innerHTML = list.map(i =>
      '<div class="card"><div class="thumb" style="background:' + i.bg + '">' + i.icon + '</div><div class="name">' + i.name + '</div><div class="meta"><span class="price">' + i.price + '</span><span>★ ' + i.rating + '</span></div></div>'
    ).join("");
  }
  input.addEventListener("input", render);
  render();
</script>
</body>
</html>`;
}

export async function createLiveDemoSession(): Promise<DemoSession> {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "sideview-demo-storefront-"));
  let currentStage = 0;
  let cycle = 0;
  let engineRef: CompanionEngine | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;

  const previewServer = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(renderStorefrontHtml(currentStage));
  });

  const previewPort = await new Promise<number>((resolve, reject) => {
    previewServer.once("error", reject);
    previewServer.listen(0, "127.0.0.1", () => {
      const addr = previewServer.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });

  const previewUrl = `http://127.0.0.1:${previewPort}`;

  const writtenFiles = new Set<string>();

  const writeFile = (rel: string, content: string) => {
    const abs = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
    writtenFiles.add(rel);
    return {
      relativePath: rel,
      absolutePath: abs,
      kind: "update" as const,
      timestamp: Date.now(),
    };
  };

  /** Clears the storefront and reports what disappeared, exactly like a file watcher would. */
  const resetFiles = () => {
    const removed = Array.from(writtenFiles, (rel) => ({
      relativePath: rel,
      absolutePath: path.join(rootDir, rel),
      kind: "delete" as const,
      timestamp: Date.now(),
    }));
    writtenFiles.clear();
    for (const entry of fs.readdirSync(rootDir)) {
      if (entry === "tsconfig.json") continue;
      fs.rmSync(path.join(rootDir, entry), { recursive: true, force: true });
    }
    return removed;
  };

  const applyStage = async (stage: number) => {
    currentStage = stage;
    if (!engineRef) return;

    if (stage === 1) {
      cycle += 1;
      const removed = resetFiles();
      if (removed.length > 0) await engineRef.handleFileBatch(removed);
      await engineRef.applyControl({ action: "set_goal", goal: "Add instant product search and make it fast" });
      await engineRef.applyControl({ action: "set_auto" });
      const ev = writeFile(
        "prisma/schema.prisma",
        `model Category {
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
}`
      );
      await engineRef.handleFileBatch([ev]);
      return;
    }

    if (stage === 2) {
      const ev1 = writeFile(
        "src/services/searchRanker.ts",
        `export async function rankProducts(prisma: any, query: string) {
  const items = await prisma.product.findMany({ where: { title: query } });
  return items.sort((a: any, b: any) => b.score - a.score);
}`
      );
      const ev2 = writeFile(
        "src/services/inventoryCheck.ts",
        `export async function filterInStock(prisma: any, ids: string[]) {
  return prisma.product.findMany({ where: { id: { in: ids }, inStock: true } });
}`
      );
      await engineRef.handleFileBatch([ev1, ev2]);
      return;
    }

    if (stage === 3) {
      const ev = writeFile(
        "src/api/search.ts",
        `import { rankProducts } from "@/services/searchRanker";
import { filterInStock } from "@/services/inventoryCheck";

export function registerSearchApi(app: any, prisma: any) {
  app.get("/api/search", async (req: any, res: any) => {
    const ranked = await rankProducts(prisma, String(req.query.q ?? ""));
    const available = await filterInStock(prisma, ranked.map((r: any) => r.id));
    res.json({ items: available });
  });
}`
      );
      await engineRef.handleFileBatch([ev]);
      return;
    }

    if (stage === 4) {
      const ev1 = writeFile(
        "src/pages/Search.tsx",
        `export function SearchPage() {
  async function search(q: string) {
    return fetch(\`/api/search?q=\${encodeURIComponent(q)}\`);
  }
  return <main><h1>Product Search</h1><button onClick={() => search("headphones")}>Go</button></main>;
}`
      );
      const ev2 = writeFile(
        "src/styles/search.css",
        `.search-bar { border-radius: 10px; background: #161b26; }`
      );
      await engineRef.handleFileBatch([ev1, ev2]);
      return;
    }

    if (stage === 5) {
      // The screen now fans out to two endpoints that share one ranking service: a real 2D graph
      const ev1 = writeFile(
        "src/pages/Search.tsx",
        `export function SearchPage() {
  async function search(q: string) {
    const res = await fetch(\`/api/search?q=\${encodeURIComponent(q)}&inStock=true\`);
    return res.json();
  }
  async function suggest(q: string) {
    const res = await fetch(\`/api/suggestions?q=\${encodeURIComponent(q)}\`);
    return res.json();
  }
  return (
    <main>
      <h1>Product Search</h1>
      <input onChange={(e) => suggest(e.target.value)} />
      <button onClick={() => search("headphones")}>Search</button>
    </main>
  );
}`
      );
      const ev2 = writeFile(
        "src/api/suggestions.ts",
        `import { rankProducts } from "@/services/searchRanker";

export function registerSuggestionsApi(app: any, prisma: any) {
  app.get("/api/suggestions", async (req: any, res: any) => {
    const ranked = await rankProducts(prisma, String(req.query.q ?? ""));
    res.json({ titles: ranked.slice(0, 5).map((r: any) => r.title) });
  });
}`
      );
      const ev3 = writeFile(
        "src/api/search.ts",
        `import { rankProducts } from "@/services/searchRanker";
import { filterInStock } from "@/services/inventoryCheck";

export function registerSearchApi(app: any, prisma: any) {
  app.get("/api/search", async (req: any, res: any) => {
    const ranked = await rankProducts(prisma, String(req.query.q ?? ""));
    const available = await filterInStock(prisma, ranked.map((r: any) => r.id));
    res.json({ items: available, total: available.length });
  });
}`
      );
      await engineRef.handleFileBatch([ev1, ev2, ev3]);
      return;
    }

    if (stage === 6) {
      const runInCycle = cycle;
      for (const [index, ms] of BENCHMARK_RUNS_MS.entries()) {
        if (index > 0) await new Promise((resolve) => setTimeout(resolve, BENCHMARK_RUN_GAP_MS));
        // "Next", "Restart" or shutdown may have moved the demo on while the runs were in progress
        if (stopped || currentStage !== 6 || cycle !== runInCycle) return;
        const ev = writeFile(
          "benchmarks/search.bench.json",
          JSON.stringify(
            {
              // One ID per demo cycle, so replaying the demo starts a fresh trend line
              id: `search-query-speed-${cycle}`,
              name: "Search query speed",
              value: ms,
              unit: "ms",
              samples: 100,
              variancePercent: 2.4,
              contextNote: "Median · 100 real runs · Indexed catalog",
            },
            null,
            2
          )
        );
        await engineRef.handleFileBatch([ev]);
      }
    }
  };

  fs.writeFileSync(
    path.join(rootDir, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }, null, 2)
  );

  const advance = async () => {
    const next = currentStage >= 6 ? 1 : currentStage + 1;
    await applyStage(next);
  };

  const restart = async () => {
    await applyStage(1);
  };

  return {
    rootDir,
    previewUrl,
    advance,
    restart,
    startLoop(engine: CompanionEngine, { autoAdvance = true } = {}) {
      engineRef = engine;
      void applyStage(1);
      if (!autoAdvance) return;
      timer = setInterval(() => {
        if (!engineRef?.getState().control.pinned) {
          void advance();
        }
      }, 6500);
      timer.unref();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      await new Promise<void>((resolve) => previewServer.close(() => resolve()));
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}
