#!/usr/bin/env node
/**
 * Checks Sideview against its own performance budget on a realistic 120-file project.
 *
 * Measured: time from saving a file until a connected browser client has received the updated drawing,
 * using the compiled build, a real HTTP server and a real event stream. The 320 ms the file watcher waits
 * to group several saves into one update is a deliberate pause and not included.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const EDITS = 25;
const PAUSE_BETWEEN_EDITS_MS = 100;
const DELIVERY_TIMEOUT_MS = 10_000;
const MAX_P95_MS = 500;
const MAX_RSS_MB = 150;
const PROJECT_FILES = 120;

const serverDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/server");
if (!fs.existsSync(path.join(serverDist, "engine.js"))) {
  console.error("No compiled build found. Run `npm run build` first.");
  process.exit(1);
}
const { CompanionEngine } = await import(pathToFileURL(path.join(serverDist, "engine.js")).href);
const { startSideviewServer } = await import(pathToFileURL(path.join(serverDist, "server.js")).href);

const TOPICS = [
  "Product", "Order", "Cart", "Customer", "Invoice", "Payment", "Shipment", "Review", "Coupon", "Category",
  "Supplier", "Warehouse", "Refund", "Address", "Session", "Message", "Report", "Campaign", "Wishlist", "Ticket",
];
const lower = (topic) => topic[0].toLowerCase() + topic.slice(1);

const service = (topic, revision = 0) => `import { cacheKey } from "@/lib/cache";
import { logger } from "@/lib/logger";

export interface ${topic}Query {
  search?: string;
  limit?: number;
}

export async function list${topic}s(prisma: any, query: ${topic}Query) {
  logger.info(cacheKey("${lower(topic)}", query.search ?? "", ${revision}));
  const rows = await prisma.${lower(topic)}.findMany({
    where: query.search ? { title: { contains: query.search } } : undefined,
    take: Math.min(query.limit ?? 20, 100),
  });
  return rows.map((row: any) => ({ ...row, label: row.title.trim() }));
}

export async function create${topic}(prisma: any, title: string) {
  if (!title.trim()) throw new Error("${topic} needs a title");
  return prisma.${lower(topic)}.create({ data: { title } });
}
`;

const api = (topic, revision = 0) => `import type { Express } from "express";
import { create${topic}, list${topic}s } from "@/services/${lower(topic)}Service";
import { requireUser } from "@/lib/auth";

export function register${topic}Routes(app: Express, prisma: any) {
  app.get("/api/${lower(topic)}s", requireUser, async (req, res) => {
    const items = await list${topic}s(prisma, { search: String(req.query.q ?? ""), limit: ${20 + revision} });
    res.json({ items, total: items.length });
  });
  app.post("/api/${lower(topic)}s", requireUser, async (req, res) => {
    res.status(201).json(await create${topic}(prisma, req.body.title));
  });
}
`;

const page = (topic, revision = 0) => `import { useEffect, useState } from "react";
import { ${topic}Card } from "../components/${topic}Card";

export function ${topic}sPage() {
  const [items, setItems] = useState<Array<{ id: string; title: string }>>([]);
  useEffect(() => {
    void fetch("/api/${lower(topic)}s?limit=20").then((res) => res.json()).then((data) => setItems(data.items));
  }, []);
  return (
    <main data-revision="${revision}">
      <h1>${topic}s</h1>
      {items.map((item) => <${topic}Card key={item.id} title={item.title} />)}
    </main>
  );
}
`;

const card = (topic) => `export function ${topic}Card({ title }: { title: string }) {
  return (
    <article className="${lower(topic)}-card">
      <h2>{title}</h2>
      <button type="button">Open ${lower(topic)}</button>
    </article>
  );
}
`;

function projectFiles() {
  const files = {
    "package.json": JSON.stringify({ name: "shop", private: true, dependencies: { react: "19", express: "5" } }, null, 2),
    "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }, null, 2),
    "prisma/schema.prisma": TOPICS.map(
      (topic, i) => `model ${topic} {
  id        String   @id @default(cuid())
  title     String
  createdAt DateTime @default(now())
${i > 0 ? `  parent    ${TOPICS[i - 1]}? @relation(fields: [parentId], references: [id])\n  parentId  String?\n` : ""}}
`
    ).join("\n"),
    "src/server.ts": `import express from "express";
${TOPICS.map((t) => `import { register${t}Routes } from "@/api/${lower(t)}s";`).join("\n")}

const app = express();
const prisma: any = {};
${TOPICS.map((t) => `register${t}Routes(app, prisma);`).join("\n")}
app.listen(3000);
`,
    "src/lib/cache.ts": `export const cacheKey = (...parts: unknown[]) => parts.join(":");\n`,
    "src/lib/logger.ts": `export const logger = { info: (message: string) => void message };\n`,
    "src/lib/auth.ts": `export const requireUser = (_req: any, _res: any, next: () => void) => next();\n`,
  };
  for (const topic of TOPICS) {
    files[`src/services/${lower(topic)}Service.ts`] = service(topic);
    files[`src/api/${lower(topic)}s.ts`] = api(topic);
    files[`src/pages/${topic}s.tsx`] = page(topic);
    files[`src/components/${topic}Card.tsx`] = card(topic);
    files[`src/styles/${lower(topic)}.css`] = `.${lower(topic)}-card { padding: 16px; border-radius: 12px; }\n`;
  }
  for (let i = 0; Object.keys(files).length < PROJECT_FILES; i++) {
    files[`src/utils/format${i}.ts`] = `export const format${i} = (value: number) => value.toFixed(${i % 4});\n`;
  }
  return files;
}

/** Reads the same event stream the browser uses and resolves waiters as soon as a matching state arrives. */
async function connectClient(url) {
  const controller = new AbortController();
  const res = await fetch(`${url}/api/events`, { signal: controller.signal });
  let waiter = null;
  let received = 0;
  const done = (async () => {
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of res.body) {
      buffered += decoder.decode(chunk, { stream: true });
      const events = buffered.split("\n\n");
      buffered = events.pop();
      for (const event of events) {
        if (!event.startsWith("data: ")) continue;
        received += 1;
        const state = JSON.parse(event.slice(6));
        if (waiter?.matches(state)) {
          waiter.resolve(performance.now());
          waiter = null;
        }
      }
    }
  })().catch(() => {});
  return {
    get received() {
      return received;
    },
    waitFor(matches, what) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No update received for ${what}`)), DELIVERY_TIMEOUT_MS);
        waiter = {
          matches,
          resolve: (at) => {
            clearTimeout(timer);
            resolve(at);
          },
        };
      });
    },
    async close() {
      controller.abort();
      await done;
    },
  };
}

const percentile = (sorted, p) => sorted[Math.ceil((p / 100) * sorted.length) - 1];
const rssMb = () => process.memoryUsage().rss / 1024 / 1024;

const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sideview-perf-")));
let engine = null;
let server = null;
let client = null;
let failed = false;

try {
  const files = projectFiles();
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(rootDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(rootDir, rel), content);
  }
  // Reading Git status is part of the real cost of an update
  const git = (...args) => execFileSync("git", args, { cwd: rootDir, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=perf", "-c", "user.email=perf@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "init");

  const startedAt = performance.now();
  engine = new CompanionEngine({ rootDir, port: 0, enableAgentContext: false, enableGit: true });
  await engine.start();
  server = await startSideviewServer({ engine, port: 0 });
  const startupMs = performance.now() - startedAt;
  client = await connectClient(server.url);

  const latencies = [];
  let peakRss = rssMb();
  for (let i = 0; i < EDITS; i++) {
    const topic = TOPICS[i % TOPICS.length];
    const [rel, content] = [
      [`src/services/${lower(topic)}Service.ts`, service(topic, i + 1)],
      [`src/api/${lower(topic)}s.ts`, api(topic, i + 1)],
      [`src/pages/${topic}s.tsx`, page(topic, i + 1)],
    ][i % 3];
    const absolutePath = path.join(rootDir, rel);

    const savedAt = performance.now();
    fs.writeFileSync(absolutePath, content);
    const timestamp = Date.now();
    // Only a drawing that shows this very edit counts as delivered
    const delivered = client.waitFor(
      (state) => state.blueprint.nodes.some((n) => n.filePath === rel && n.lastChangedAt >= timestamp),
      rel
    );
    await Promise.all([
      engine.handleFileBatch([{ relativePath: rel, absolutePath, kind: "update", timestamp }]),
      delivered.then((at) => latencies.push(at - savedAt)),
    ]);
    peakRss = Math.max(peakRss, rssMb());
    await new Promise((resolve) => setTimeout(resolve, PAUSE_BETWEEN_EDITS_MS));
  }

  latencies.sort((a, b) => a - b);
  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const line = (ok, label, value, budget) => `  ${ok ? "✓" : "✗"} ${label.padEnd(26)}${value.padStart(9)}   (budget ${budget})`;
  const okLatency = p95 < MAX_P95_MS;
  const okMemory = peakRss < MAX_RSS_MB;
  failed = !okLatency || !okMemory;

  console.log(`\nSideview performance budget: ${Object.keys(files).length} files, ${EDITS} edits, ${client.received} updates received\n`);
  console.log(`    ${"Startup".padEnd(26)}${`${startupMs.toFixed(0)} ms`.padStart(9)}`);
  console.log(`    ${"Save to browser, p50".padEnd(26)}${`${p50.toFixed(1)} ms`.padStart(9)}`);
  console.log(line(okLatency, "Save to browser, p95", `${p95.toFixed(1)} ms`, `< ${MAX_P95_MS} ms`));
  console.log(line(okMemory, "Memory, highest reading", `${peakRss.toFixed(0)} MB`, `< ${MAX_RSS_MB} MB`));
  console.log(failed ? "\nBudget exceeded.\n" : "\nWithin budget.\n");
} catch (err) {
  failed = true;
  console.error("Performance check could not finish:", err);
} finally {
  await client?.close();
  await server?.close();
  await engine?.stop();
  fs.rmSync(rootDir, { recursive: true, force: true });
}
// Set instead of process.exit(), so a forgotten timer or open handle shows up as a hanging script
process.exitCode = failed ? 1 : 0;
