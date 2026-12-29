import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { routeEdges, type CardRect, type RoutedEdge } from "../src/client/utils/routeEdges.js";
import { RepoAnalyzer } from "../src/server/analyzer/index.js";
import { runDoctorCommand } from "../src/server/commands/doctor.js";
import { runInitCommand } from "../src/server/commands/init.js";
import { CompanionEngine } from "../src/server/engine.js";
import { BenchmarkCollector } from "../src/server/observers/benchmarkCollector.js";
import { probePreviewUrl } from "../src/server/observers/devServerDetector.js";
import { startSideviewServer, type SideviewHttpServer } from "../src/server/server.js";
import type { BlueprintEdge, VisualState } from "../src/shared/types.js";
import { createRepo, type FixtureRepo } from "./fixtures/builders.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tempRepo(files: Record<string, string> = {}): FixtureRepo {
  const repo = createRepo("v05", files);
  cleanups.push(repo.cleanup);
  return repo;
}

/** API talks straight to the table, so one trace can prove both blocks and the link between them. */
const SEARCH_APP = {
  "prisma/schema.prisma": "model Product {\n  id String @id\n  title String\n}\n",
  "src/api/search.ts": `export function register(app: any, prisma: any) {
  app.get("/api/search", async (_req: any, res: any) => res.json(await prisma.product.findMany()));
}
`,
};

async function startSideview(
  repo: FixtureRepo,
  options: { previewUrl?: string } = {}
): Promise<{ engine: CompanionEngine; server: SideviewHttpServer; state(): Promise<VisualState> }> {
  const engine = new CompanionEngine({
    rootDir: repo.rootDir,
    port: 0,
    previewUrl: options.previewUrl,
    enableTraces: true,
    enableAgentContext: false,
    decisionCooldownMs: 0,
  });
  await engine.start();
  cleanups.push(() => engine.stop());
  const server = await startSideviewServer({ engine, port: 0 });
  cleanups.push(() => server.close());
  return {
    engine,
    server,
    state: async () => (await (await fetch(`${server.url}/api/state`)).json()) as VisualState,
  };
}

/** Plain http, because browsers and fetch manage the Origin header themselves. */
function request(
  server: SideviewHttpServer,
  method: string,
  pathname: string,
  headers: Record<string, string> = {},
  body?: string | Buffer
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: server.port, method, path: pathname, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") })
        );
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

function searchTrace(options: { apiMs: number; dbMs?: number; index?: number }) {
  const { apiMs, dbMs = 5, index = 0 } = options;
  const start = 1_760_000_000_000_000_000n + BigInt(index) * 1_000_000_000n;
  const at = (ms: number) => String(start + BigInt(Math.round(ms * 1e6)));
  const traceId = index.toString(16).padStart(32, "a");
  const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  return [
    {
      traceId,
      spanId: "00000000000000a1",
      name: "GET /api/search",
      kind: 2,
      startTimeUnixNano: at(0),
      endTimeUnixNano: at(apiMs),
      attributes: [attr("http.request.method", "GET"), attr("http.route", "/api/search")],
    },
    {
      traceId,
      spanId: "00000000000000b2",
      parentSpanId: "00000000000000a1",
      name: "prisma:client:operation",
      kind: 3,
      startTimeUnixNano: at(1),
      endTimeUnixNano: at(1 + dbMs),
      attributes: [attr("db.system", "postgresql"), attr("db.collection.name", "public.Product")],
    },
  ];
}

const otlp = (spans: unknown[]) => JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] });

const sendTraces = (server: SideviewHttpServer, spans: unknown[]) =>
  request(server, "POST", "/v1/traces", { "Content-Type": "application/json" }, otlp(spans));

describe("OTLP live traces", () => {
  it("upgrades the matching API, database and the link between them to observed", async () => {
    const { server, state } = await startSideview(tempRepo(SEARCH_APP));
    const before = await state();
    expect(before.runtime).toMatchObject({ active: false, observedSpans: 0, observedRoutes: [] });
    expect(before.blueprint.nodes.every((n) => n.evidence === "detected")).toBe(true);

    const res = await sendTraces(server, searchTrace({ apiMs: 42, dbMs: 12.5 }));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ partialSuccess: {} });

    const after = await state();
    const node = (id: string) => after.blueprint.nodes.find((n) => n.id === id);
    expect(node("api:GET:/api/search")).toMatchObject({ evidence: "observed", observedLatencyMs: 42 });
    expect(node("db:product")).toMatchObject({ evidence: "observed", observedLatencyMs: 12.5 });
    expect(after.blueprint.edges.find((e) => e.id === "api:GET:/api/search->db:product")).toMatchObject({
      evidence: "observed",
      active: true,
    });
    expect(after.runtime).toMatchObject({ active: true, observedSpans: 2, observedRoutes: ["/api/search"] });
    expect(after.runtime.lastTraceAt).toBeGreaterThan(Date.now() - 10_000);
  });

  it("leaves blocks untouched when the traffic belongs to another route or method", async () => {
    const { server, state } = await startSideview(tempRepo(SEARCH_APP));
    const [span] = searchTrace({ apiMs: 10 });
    await sendTraces(server, [
      {
        ...span,
        name: "POST /api/search",
        attributes: [
          { key: "http.request.method", value: { stringValue: "POST" } },
          { key: "http.route", value: { stringValue: "/api/search" } },
        ],
      },
    ]);
    const after = await state();
    expect(after.runtime.observedSpans).toBe(1);
    expect(after.blueprint.nodes.every((n) => n.evidence === "detected")).toBe(true);
  });

  it("reports a speed change only once enough live requests show it", async () => {
    const { server, state } = await startSideview(tempRepo(SEARCH_APP));

    await sendTraces(server, [120, 121, 40, 41].flatMap((apiMs, index) => searchTrace({ apiMs, index })));
    expect((await state()).speed).toMatchObject({ available: false, latest: null });

    // Now a full before/after window: the older half is slow, the recent half is fast
    const steady = [119, 120, 121, 120, 40, 41, 39, 40, 40, 40];
    await sendTraces(server, steady.flatMap((apiMs, i) => searchTrace({ apiMs, index: 10 + i })));
    const { speed } = await state();
    expect(speed.available).toBe(true);
    expect(speed.latest).toMatchObject({
      name: "GET /api/search",
      unit: "ms",
      improved: true,
      afterValue: 40,
      samples: 14,
      sourceFile: "live traffic",
    });
    expect(speed.latest!.beforeValue).toBeGreaterThan(100);
  });

  it("accepts gzip and an empty export", async () => {
    const { server, state } = await startSideview(tempRepo(SEARCH_APP));
    const gzipped = await request(
      server,
      "POST",
      "/v1/traces",
      { "Content-Type": "application/json", "Content-Encoding": "gzip" },
      gzipSync(otlp(searchTrace({ apiMs: 8 })))
    );
    expect(gzipped.status).toBe(200);
    expect((await sendTraces(server, [])).status).toBe(200);
    expect((await state()).runtime.observedSpans).toBe(2);
  });

  it("answers 415 for protobuf and non-JSON, 400 for broken JSON, and explains the fix", async () => {
    const { server, state } = await startSideview(tempRepo(SEARCH_APP));
    const protobuf = await request(
      server,
      "POST",
      "/v1/traces",
      { "Content-Type": "application/x-protobuf" },
      Buffer.from([0x0a, 0x13, 0x08, 0x96])
    );
    expect(protobuf.status).toBe(415);
    expect(JSON.parse(protobuf.body).error).toContain("OTEL_EXPORTER_OTLP_PROTOCOL=http/json");

    const text = await request(server, "POST", "/v1/traces", { "Content-Type": "text/plain" }, "hello");
    expect(text.status).toBe(415);

    const broken = await request(server, "POST", "/v1/traces", { "Content-Type": "application/json" }, "{oops");
    expect(broken.status).toBe(400);
    expect((await state()).runtime.observedSpans).toBe(0);
  });

  it("answers 413 above 512 KB, also when hidden behind gzip, and keeps working", async () => {
    const { server, state } = await startSideview(tempRepo(SEARCH_APP));
    const oversized = JSON.stringify({ resourceSpans: [], padding: "x".repeat(513 * 1024) });
    const headers = { "Content-Type": "application/json" };

    expect((await request(server, "POST", "/v1/traces", headers, oversized)).status).toBe(413);
    const bomb = await request(
      server,
      "POST",
      "/v1/traces",
      { ...headers, "Content-Encoding": "gzip" },
      gzipSync(oversized)
    );
    expect(bomb.status).toBe(413);

    expect((await sendTraces(server, searchTrace({ apiMs: 9 }))).status).toBe(200);
    expect((await state()).runtime.observedSpans).toBe(2);
  });
});

describe("Localhost-only API", () => {
  const protectedCalls: Array<[string, string, string]> = [
    ["POST", "/api/settings/translator", JSON.stringify({ mode: "openai", apiKey: "stolen" })],
    ["POST", "/api/control", JSON.stringify({ action: "set_goal", goal: "hacked" })],
    ["POST", "/api/preview/snapshot", ""],
    ["GET", "/api/state", ""],
    ["GET", "/api/node-snippet?file=src/api/search.ts", ""],
  ];

  it.each(protectedCalls)("refuses %s %s from another website", async (method, pathname, body) => {
    const { server, engine } = await startSideview(tempRepo(SEARCH_APP));
    for (const origin of ["https://evil.example", "http://localhost.evil.example", "http://localhost:5179", "http://127.0.0.1:8000", "null"]) {
      const res = await request(server, method, pathname, { Origin: origin, "Content-Type": "application/json" }, body);
      expect(res.status).toBe(403);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.body).not.toContain("prisma");
    }
    const preflight = await request(server, "OPTIONS", pathname, {
      Origin: "https://evil.example",
      "Access-Control-Request-Method": method,
    });
    expect(preflight.status).toBe(403);

    // Refused means refused: nothing was applied behind the error
    expect(engine.getState().translator.mode).toBe("rules");
    expect(engine.getState().control.manualGoal).toBeNull();
  });

  it("allows Sideview's own origin and native requests without an Origin", async () => {
    const { server } = await startSideview(tempRepo(SEARCH_APP));
    const origin = `http://127.0.0.1:${server.port}`;
    const json = { "Content-Type": "application/json" };

    const translator = await request(server, "POST", "/api/settings/translator", { Origin: origin, ...json }, '{"mode":"rules"}');
    expect(translator.status).toBe(200);
    expect(translator.headers["access-control-allow-origin"]).toBe(origin);

    const goal = JSON.stringify({ action: "set_goal", goal: "Add search" });
    expect((await request(server, "POST", "/api/control", { Origin: origin, ...json }, goal)).status).toBe(200);
    expect((await request(server, "POST", "/api/control", json, goal)).status).toBe(200);
    // No app is running, so there is nothing to capture, but the call itself is allowed
    const snapshot = await request(server, "POST", "/api/preview/snapshot", { Origin: origin });
    expect(snapshot.status).toBe(200);
    expect(snapshot.headers["x-sideview-snapshot-error"]).toBe("No live app address to capture yet");
    expect((await request(server, "OPTIONS", "/api/control", { Origin: origin })).status).toBe(204);
  });

  it("blocks DNS-rebinding Host headers even when Origin matches Host", async () => {
    const { server } = await startSideview(tempRepo(SEARCH_APP));
    for (const pathname of ["/api/state", "/api/node-snippet?file=src/api/search.ts"]) {
      const res = await request(server, "GET", pathname, {
        Host: "evil.attacker.example",
        Origin: "http://evil.attacker.example",
      });
      expect(res.status).toBe(403);
      expect(res.body).not.toContain("prisma");
    }
  });

  it("accepts opt-in allowedHosts for tunnels", async () => {
    const repo = tempRepo(SEARCH_APP);
    const engine = new CompanionEngine({
      rootDir: repo.rootDir,
      port: 0,
      enableAgentContext: false,
      decisionCooldownMs: 0,
    });
    await engine.start();
    cleanups.push(() => engine.stop());
    const server = await startSideviewServer({ engine, port: 0, allowedHosts: ["tunnel.example"] });
    cleanups.push(() => server.close());

    const res = await request(server, "GET", "/api/state", { Host: "tunnel.example" });
    expect(res.status).toBe(200);
  });

  it("refuses POST /v1/traces from a foreign website Origin", async () => {
    const { server, state } = await startSideview(tempRepo(SEARCH_APP));
    const res = await request(
      server,
      "POST",
      "/v1/traces",
      { Origin: "https://evil.example", "Content-Type": "application/json" },
      otlp(searchTrace({ apiMs: 12 }))
    );
    expect(res.status).toBe(403);
    expect((await state()).runtime.observedSpans).toBe(0);
  });
});

describe("Benchmark results", () => {
  const ingest = (repo: FixtureRepo, collector: BenchmarkCollector, file: string, value: unknown) => {
    repo.write(file, JSON.stringify(value));
    return collector.ingestFile(file);
  };

  it("reads Tinybench results from both layouts and skips tasks that threw", () => {
    const repo = tempRepo();
    const collector = new BenchmarkCollector(repo.rootDir);
    const run = (mean: number, nested: boolean) => {
      const stats = { mean, rme: 1.24, samples: Array.from({ length: 64 }, () => mean) };
      return {
        tasks: [
          { name: "broken", result: { error: { message: "boom" }, mean: 0.001 } },
          { name: "rank products", result: nested ? { latency: stats } : stats },
        ],
      };
    };

    // The first run is only a baseline: no comparison is invented for it
    expect(ingest(repo, collector, "tinybench.json", run(2, false))).toBeNull();
    expect(collector.getState().available).toBe(false);

    expect(ingest(repo, collector, "tinybench.json", run(0.5, true))).toMatchObject({
      name: "rank products",
      unit: "ms",
      beforeValue: 2,
      afterValue: 0.5,
      deltaPercent: 75,
      improved: true,
      samples: 64,
      variancePercent: 1.2,
      noisy: false,
    });
  });

  it("compares Autocannon runs by median latency", () => {
    const repo = tempRepo();
    const collector = new BenchmarkCollector(repo.rootDir);
    const run = (p50: number) => ({
      url: "http://localhost:3000/api/search",
      duration: 10,
      errors: 0,
      timeouts: 0,
      non2xx: 0,
      latency: { average: p50 + 1, p50, stddev: 4 },
      requests: { average: 900, total: 9000 },
    });
    expect(ingest(repo, collector, "autocannon-search.json", run(80))).toBeNull();
    expect(ingest(repo, collector, "autocannon-search.json", run(20))).toMatchObject({
      name: "/api/search response time",
      beforeValue: 80,
      afterValue: 20,
      deltaPercent: 75,
      samples: 9000,
      noisy: false,
      contextNote: "Median · 9000 real requests · 900 per second",
    });
  });

  it.each([{ errors: 1 }, { non2xx: 3 }, { timeouts: 2 }])(
    "rejects an Autocannon run with %o and withdraws the earlier comparison",
    (failure) => {
      const repo = tempRepo();
      const collector = new BenchmarkCollector(repo.rootDir);
      const run = (p50: number, extra = {}) => ({
        url: "http://localhost:3000/api/search",
        errors: 0,
        timeouts: 0,
        non2xx: 0,
        latency: { average: p50, p50 },
        requests: { total: 500 },
        ...extra,
      });
      ingest(repo, collector, "autocannon.json", run(80));
      ingest(repo, collector, "autocannon.json", run(20));
      expect(collector.getState().available).toBe(true);

      // Failed requests are often fast, so this would otherwise look like a huge win
      expect(ingest(repo, collector, "autocannon.json", run(1, failure))).toBeNull();
      expect(collector.getState()).toMatchObject({ available: false, latest: null });

      expect(ingest(repo, collector, "autocannon.json", run(21))?.trend).toEqual([80, 20, 21]);
    }
  );

  it("reads bundle sizes in KB, adding up assets but not source maps", () => {
    const repo = tempRepo();
    const collector = new BenchmarkCollector(repo.rootDir);
    expect(ingest(repo, collector, "bundle-stats.json", { totalKb: 400 })).toBeNull();
    expect(
      ingest(repo, collector, "bundle-stats.json", {
        assets: [
          { name: "index.js", size: 200 * 1024 },
          { name: "index.css", size: 40 * 1024 },
          { name: "index.js.map", size: 900 * 1024 },
        ],
      })
    ).toMatchObject({
      name: "Bundle size",
      unit: "kb",
      beforeValue: 400,
      afterValue: 240,
      deltaPercent: 40,
      improved: true,
      noisy: false, // exact output, so a single run is conclusive
      contextNote: "2 files combined · Exact build output",
    });
  });

  it("keeps the trend across restarts without counting the same run twice", () => {
    const repo = tempRepo();
    const historyFile = path.join(repo.rootDir, ".sideview-cache", "benchmarks-history.json");
    const run = (value: number) => ({ name: "Search", value, unit: "ms", samples: 50, variancePercent: 1 });

    const first = new BenchmarkCollector(repo.rootDir);
    for (const value of [100, 80, 60]) ingest(repo, first, "search.bench.json", run(value));
    expect(first.getState().latest?.trend).toEqual([100, 80, 60]);
    expect(JSON.parse(fs.readFileSync(historyFile, "utf8"))).toMatchObject({
      version: 1,
      metrics: { search: { unit: "ms", baseline: 100, trend: [100, 80, 60] } },
    });
    // The cache folder hides itself from Git
    expect(fs.readFileSync(path.join(repo.rootDir, ".sideview-cache", ".gitignore"), "utf8")).toBe("*\n");

    const restarted = new BenchmarkCollector(repo.rootDir);
    expect(restarted.ingestFile("search.bench.json")?.trend).toEqual([100, 80, 60]);
    expect(ingest(repo, restarted, "search.bench.json", run(50))).toMatchObject({
      beforeValue: 100,
      afterValue: 50,
      trend: [100, 80, 60, 50],
    });
  });

  it("starts fresh when the history file is damaged", () => {
    const repo = tempRepo({ ".sideview-cache/benchmarks-history.json": "{ not json" });
    const collector = new BenchmarkCollector(repo.rootDir);
    expect(ingest(repo, collector, "a.bench.json", { name: "A", before: 10, after: 5 })?.trend).toEqual([10, 5]);
  });
});

describe("Rapid retry hint", () => {
  const FILE = "src/services/checkoutTotal.ts";
  const VALID = "export const total = (n: number) => n;\n";
  const BROKEN = "export const total = (n: number => {{{\n";

  function edits(contents: string[], ageMs = 0) {
    const repo = tempRepo({ [FILE]: VALID });
    const analyzer = new RepoAnalyzer(repo.rootDir);
    analyzer.indexAll();
    for (const content of contents) {
      analyzer.applyBatch([{ ...repo.write(FILE, content), timestamp: Date.now() - ageMs }]);
    }
    return analyzer;
  }

  it("stays quiet during normal editing", () => {
    expect(edits([VALID, BROKEN, VALID, VALID]).getRetryHint()).toBeNull();
    expect(edits(Array(6).fill(VALID)).getRetryHint()).toBeNull();
  });

  it("notices repeated broken saves and heavy iteration", () => {
    expect(edits([BROKEN, VALID, BROKEN, VALID, VALID]).getRetryHint()).toEqual({
      filePath: FILE,
      nodeLabel: "Checkout Total",
      count: 5,
      message: "Refining Checkout Total (5 rapid edits)",
    });
    expect(edits(Array(7).fill(VALID)).getRetryHint()?.message).toBe("Iterating heavily on Checkout Total (7 saves)");
  });

  it("forgets the loop after two quiet minutes", () => {
    expect(edits(Array(9).fill(BROKEN), 2 * 60 * 1000 + 1000).getRetryHint()).toBeNull();
  });

  it("reaches the browser as part of the live state", async () => {
    const repo = tempRepo({ [FILE]: VALID });
    const { engine, state } = await startSideview(repo);
    for (let i = 0; i < 7; i++) {
      await engine.handleFileBatch([repo.write(FILE, `export const total = (n: number) => n + ${i};\n`)]);
    }
    expect((await state()).retryHint).toMatchObject({ filePath: FILE, nodeLabel: "Checkout Total" });
  });
});

describe("Sign-in walls in the live preview", () => {
  async function startApp(handler: http.RequestListener): Promise<string> {
    const app = http.createServer(handler);
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => app.close(() => resolve())));
    return `http://127.0.0.1:${(app.address() as net.AddressInfo).port}`;
  }

  const loginWall: http.RequestListener = (req, res) => {
    if (req.url?.startsWith("/login")) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<form>Sign in</form>");
      return;
    }
    res.writeHead(302, { Location: "/login?next=" + encodeURIComponent(req.url ?? "/") });
    res.end();
  };

  it("recognizes a redirect to the login page and a 401", async () => {
    const redirecting = await startApp(loginWall);
    expect(await probePreviewUrl(`${redirecting}/orders`)).toMatchObject({
      reachable: true,
      embeddable: false,
      authBlocked: true,
      blockReason: "Route redirects to a login screen (/login)",
    });
    // Opening the login page on purpose is not being blocked
    expect(await probePreviewUrl(`${redirecting}/login`)).toMatchObject({ authBlocked: false, embeddable: true });

    const unauthorized = await startApp((_req, res) => {
      res.writeHead(401);
      res.end();
    });
    expect(await probePreviewUrl(unauthorized)).toMatchObject({
      authBlocked: true,
      blockReason: "Route requires sign-in (HTTP 401)",
      statusCode: 401,
    });
  });

  it("stops a chain of local redirects before the first request to another origin", async () => {
    let calls = 0;
    const target = await startApp((_req, res) => { calls++; res.end(); });
    const app = await startApp((req, res) => {
      res.writeHead(302, { Location: req.url === "/" ? "/second" : target });
      res.end();
    });
    expect(await probePreviewUrl(app)).toMatchObject({
      reachable: true, embeddable: false, blockReason: "The app redirects to a different origin",
    });
    expect(calls).toBe(0);
  });

  it("does not confuse ordinary redirects with a login", async () => {
    const app = await startApp((req, res) => {
      if (req.url === "/authors") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("Authors");
      } else {
        res.writeHead(302, { Location: "/authors" });
        res.end();
      }
    });
    expect(await probePreviewUrl(`${app}/`)).toMatchObject({ authBlocked: false, embeddable: true });
  });

  it("shows up in the state and stops snapshots of the login page", async () => {
    const url = await startApp(loginWall);
    const { server, state } = await startSideview(tempRepo(SEARCH_APP), { previewUrl: url });
    expect((await state()).preview).toMatchObject({ available: true, authBlocked: true, embeddable: false });
    const res = await request(server, "POST", "/api/preview/snapshot");
    expect(res.headers["x-sideview-snapshot-error"]).toBe("Route redirects to a login screen (/login)");
    expect((JSON.parse(res.body) as VisualState).preview.afterSnapshotUrl).toBeNull();
  });
});

describe("Headline from the agent's goal", () => {
  it.each([
    ["Add instant product search and make it fast", "Instant Product Search"],
    ["Build a dashboard with charts for sales", "Dashboard With Charts"],
    ["Create a login page", "Login Page"],
  ])("turns %j into %j", async (goal, headline) => {
    const { engine } = await startSideview(tempRepo(SEARCH_APP));
    expect((await engine.applyControl({ action: "set_goal", goal })).headline).toBe(headline);
  });
});

describe("sideview init", () => {
  const readConfig = (repo: FixtureRepo) => fs.readFileSync(path.join(repo.rootDir, ".t3", "t3.json"), "utf8");

  it("adds the action without touching other scripts or keys, and only once", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const existing = {
      theme: "dark",
      scripts: [{ id: "dev", name: "Dev server", command: "npm run dev" }],
      nested: { keep: [1, 2, 3] },
    };
    const repo = tempRepo({ ".t3/t3.json": JSON.stringify(existing, null, 4) });

    const first = await runInitCommand({ targetDir: repo.rootDir, port: 4400 });
    expect(first.action).toBe("updated");
    const saved = readConfig(repo);
    expect(JSON.parse(saved)).toEqual({
      ...existing,
      scripts: [
        existing.scripts[0],
        {
          id: "sideview",
          name: "Sideview Companion",
          command: "sideview . --port 4400 --strict-port",
          previewUrl: "http://localhost:4400",
          autoOpenPreview: true,
        },
      ],
    });
    expect(saved).toContain('\n    "theme"'); // the file's own indentation is kept

    expect((await runInitCommand({ targetDir: repo.rootDir, port: 4400 })).action).toBe("unchanged");
    expect(readConfig(repo)).toBe(saved);

    // A new port updates the entry in place, along with anything the user added to it
    const custom = JSON.parse(saved);
    custom.scripts[1].icon = "eye";
    repo.write(".t3/t3.json", JSON.stringify(custom));
    await runInitCommand({ targetDir: repo.rootDir, port: 4500 });
    const updated = JSON.parse(readConfig(repo));
    expect(updated.scripts).toHaveLength(2);
    expect(updated.scripts[1]).toMatchObject({ icon: "eye", previewUrl: "http://localhost:4500" });
  });

  it("writes nothing in a dry run", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const repo = tempRepo();
    const result = await runInitCommand({ targetDir: repo.rootDir, port: 4310, dryRun: true });
    expect(result).toMatchObject({ action: "created", dryRun: true });
    expect(log.mock.calls.flat().join("\n")).toContain("sideview . --port 4310 --strict-port");
    expect(fs.existsSync(path.join(repo.rootDir, ".t3"))).toBe(false);
    repo.write(".t3/t3.json", JSON.stringify({ scripts: [{ id: "other", command: "unrelated-private-action" }] }));
    await runInitCommand({ targetDir: repo.rootDir, port: 4310, dryRun: true });
    expect(log.mock.calls.flat().join("\n")).not.toContain("unrelated-private-action");
  });

  it("never overwrites a file it cannot read safely", async () => {
    for (const content of ["{ // comment\n}", "[]", '{"scripts": {}}']) {
      const repo = tempRepo({ ".t3/t3.json": content });
      await expect(runInitCommand({ targetDir: repo.rootDir, port: 4310 })).rejects.toThrow("left untouched");
      expect(readConfig(repo)).toBe(content);
    }
  });
});

describe("sideview doctor", () => {
  it("reports what it finds and leaves the project untouched", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const repo = tempRepo(SEARCH_APP);
    const report = await runDoctorCommand({ targetDir: repo.rootDir });
    const check = (id: string) => report.checks.find((c) => c.id === id);
    expect(report.ok).toBe(true);
    expect(check("parser")?.status).toBe("ok");
    expect(check("project")).toMatchObject({ status: "ok", data: { nodes: 2, entities: 1 } });
    expect(check("t3-action")?.status).toBe("optional");
    expect(fs.readdirSync(repo.rootDir).sort()).toEqual(["prisma", "src"]);

    await runInitCommand({ targetDir: repo.rootDir, port: 4310 });
    const again = await runDoctorCommand({ targetDir: repo.rootDir });
    expect(again.checks.find((c) => c.id === "t3-action")?.status).toBe("ok");
  });

  it("prints nothing but JSON with --json, so scripts can read it", async () => {
    const repo = tempRepo(SEARCH_APP);
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import",
      "tsx",
      path.resolve("src/server/cli.ts"),
      "doctor",
      repo.rootDir,
      "--json",
    ]);
    const report = JSON.parse(stdout);
    expect(report).toMatchObject({ ok: true, projectRoot: repo.rootDir });
    expect(report.checks.map((c: { id: string }) => c.id)).toEqual([
      "node",
      "watcher",
      "parser",
      "project",
      "dev-server",
      "t3-action",
      "ollama",
      "snapshots",
    ]);
  }, 20_000);
});

describe("Busy port", () => {
  /** Below 49152, so the system does not hand the neighbouring port to another process mid-test. */
  async function occupyPort(): Promise<number> {
    for (let attempt = 0; attempt < 50; attempt++) {
      const port = 18_000 + Math.floor(Math.random() * 20_000);
      const blocker = net.createServer();
      const bound = await new Promise<boolean>((resolve) => {
        blocker.once("error", () => resolve(false));
        blocker.listen(port, "127.0.0.1", () => resolve(true));
      });
      if (!bound) continue;
      cleanups.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
      return port;
    }
    throw new Error("No free port to occupy");
  }

  function idleEngine(port: number): CompanionEngine {
    return new CompanionEngine({ rootDir: tempRepo(SEARCH_APP).rootDir, port, enableAgentContext: false });
  }

  it("moves on to a free port and says which one was busy", async () => {
    const busyPort = await occupyPort();
    const server = await startSideviewServer({ engine: idleEngine(busyPort), port: busyPort });
    cleanups.push(() => server.close());
    expect(server.fellBackFromPort).toBe(busyPort);
    expect(server.port).not.toBe(busyPort);
    expect(server.url).toBe(`http://localhost:${server.port}`);
    expect((await fetch(`${server.url}/api/health`)).status).toBe(200);
  });

  it("stops instead when the port is strict", async () => {
    const busyPort = await occupyPort();
    await expect(
      startSideviewServer({ engine: idleEngine(busyPort), port: busyPort, strictPort: true })
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
  });

  it("reports no fallback when the requested port was free", async () => {
    const server = await startSideviewServer({ engine: idleEngine(0), port: 0 });
    cleanups.push(() => server.close());
    expect(server.fellBackFromPort).toBeUndefined();
  });
});

describe("Blueprint connector routing", () => {
  const GUTTER = 24;

  function edge(from: string, to: string): BlueprintEdge {
    return { id: `${from}->${to}`, from, to, evidence: "detected", active: false };
  }

  /** Lays cards out like the Blueprint: one or two per row, full width shared between them. */
  function layout(rows: string[][]) {
    const rects = new Map<string, CardRect>();
    const rowOf = new Map<string, number>();
    rows.forEach((ids, row) => {
      const width = ids.length > 1 ? 162 : 340;
      ids.forEach((id, column) => {
        rects.set(id, { left: column * (width + 16), top: row * 90, width, height: 58 });
        rowOf.set(id, row);
      });
    });
    return { rects, rowOf };
  }

  function route(rows: string[][], edges: BlueprintEdge[], gutter = GUTTER) {
    const { rects, rowOf } = layout(rows);
    return { rects, routed: new Map(routeEdges(edges, rects, rowOf, gutter).map((e) => [e.id, e])) };
  }

  /** Follows the drawn path (M, L and C commands) in small steps. */
  function samplePath(d: string): Array<{ x: number; y: number }> {
    const points: Array<{ x: number; y: number }> = [];
    let pen = { x: 0, y: 0 };
    for (const [, command, args] of d.matchAll(/([MLC])([^MLC]*)/g)) {
      const n = args.trim().split(/[\s,]+/).map(Number);
      expect(n.every(Number.isFinite)).toBe(true);
      if (command === "C") {
        const from = pen;
        for (let t = 0; t <= 1; t += 0.02) {
          const u = 1 - t;
          const at = (a: number, b: number, c: number, e: number) =>
            u ** 3 * a + 3 * u * u * t * b + 3 * u * t * t * c + t ** 3 * e;
          points.push({ x: at(from.x, n[0], n[2], n[4]), y: at(from.y, n[1], n[3], n[5]) });
        }
        pen = { x: n[4], y: n[5] };
      } else {
        const to = { x: n[0], y: n[1] };
        if (command === "L") {
          for (let t = 0; t <= 1; t += 0.05) {
            points.push({ x: pen.x + (to.x - pen.x) * t, y: pen.y + (to.y - pen.y) * t });
          }
        }
        pen = to;
      }
    }
    return points;
  }

  function crossedCards(line: RoutedEdge, rects: Map<string, CardRect>): string[] {
    const points = samplePath(line.d);
    return Array.from(rects)
      .filter(([, r]) =>
        points.some((p) => p.x > r.left && p.x < r.left + r.width && p.y > r.top && p.y < r.top + r.height)
      )
      .map(([id]) => id);
  }

  it("gives every link its own anchor when a card has several", () => {
    const { rects, routed } = route(
      [["ui"], ["search", "suggest"], ["ranker"]],
      [edge("ui", "search"), edge("ui", "suggest"), edge("search", "ranker"), edge("suggest", "ranker")]
    );
    const uiStarts = [routed.get("ui->search")!.start.x, routed.get("ui->suggest")!.start.x];
    const rankerEnds = [routed.get("search->ranker")!.end.x, routed.get("suggest->ranker")!.end.x];
    // Left target leaves on the left, right target on the right, clearly apart and never crossing
    expect(uiStarts[1] - uiStarts[0]).toBeGreaterThan(40);
    expect(rankerEnds[1] - rankerEnds[0]).toBeGreaterThan(40);

    const ui = rects.get("ui")!;
    for (const x of uiStarts) {
      expect(x).toBeGreaterThan(ui.left);
      expect(x).toBeLessThan(ui.left + ui.width);
    }
  });

  it("centres a single link and separates incoming from outgoing on the same side", () => {
    const single = route([["a"], ["b"]], [edge("a", "b")]);
    expect(single.routed.get("a->b")!.start.x).toBe(170);
    expect(single.routed.get("a->b")!.heading).toBe("down");

    const both = route([["a"], ["b"]], [edge("a", "b"), edge("b", "a")]);
    expect(both.routed.get("a->b")!.start.x).not.toBe(both.routed.get("b->a")!.end.x);
    expect(both.routed.get("b->a")!.heading).toBe("up");
  });

  it("sends links that skip a row through the outer gutter, around every card", () => {
    const rows = [["ui"], ["api"], ["logic"], ["db"]];
    const edges = [edge("ui", "api"), edge("api", "logic"), edge("logic", "db"), edge("ui", "logic"), edge("api", "db"), edge("ui", "db")];
    const { rects, routed } = route(rows, edges);
    expect(routed.size).toBe(edges.length);

    for (const id of ["ui->logic", "api->db", "ui->db"]) {
      const line = routed.get(id)!;
      const xs = samplePath(line.d).map((p) => p.x);
      const outside = Math.min(...xs) < 0 || Math.max(...xs) > 340;
      expect(outside, `${id} leaves the column of cards`).toBe(true);
      expect(Math.min(...xs)).toBeGreaterThanOrEqual(-GUTTER);
      expect(Math.max(...xs)).toBeLessThanOrEqual(340 + GUTTER);
    }
    for (const line of routed.values()) expect(crossedCards(line, rects), line.id).toEqual([]);
  });

  it("keeps skipping links clear of cards in two-column rows as well", () => {
    const { rects, routed } = route(
      [["ui"], ["search", "suggest"], ["ranker", "stock"], ["product", "category"]],
      [edge("ui", "ranker"), edge("search", "product"), edge("suggest", "product"), edge("ui", "category"), edge("product", "ui")]
    );
    for (const line of routed.values()) expect(crossedCards(line, rects), line.id).toEqual([]);
  });

  it("puts overlapping gutter links into separate lanes, even when the gutter is tight", () => {
    const rows = [["a"], ["b"], ["c"], ["d"], ["e"]];
    // All three overlap; with alternating sides at least two share a gutter
    const edges = [edge("a", "c"), edge("a", "d"), edge("a", "e"), edge("b", "e")];
    for (const gutter of [GUTTER, 16]) {
      const { routed } = route(rows, edges, gutter);
      const rails = Array.from(routed.values(), (line) => {
        const xs = samplePath(line.d).map((p) => p.x);
        const min = Math.min(...xs);
        return Number((min < 0 ? min : Math.max(...xs)).toFixed(2));
      });
      expect(new Set(rails).size).toBe(rails.length);
      for (const x of rails) expect(x < 0 ? -x : x - 340).toBeLessThanOrEqual(gutter);
    }
  });

  it("draws neighbours in one row straight and ignores links to missing cards", () => {
    const { routed } = route([["a", "b"]], [edge("a", "b"), edge("a", "ghost"), edge("a", "a")]);
    expect(Array.from(routed.keys())).toEqual(["a->b"]);
    expect(routed.get("a->b")).toMatchObject({ heading: "right" });
    expect(routed.get("a->b")!.d).not.toContain("C");
    expect(routeEdges([edge("a", "b")], new Map(), new Map(), GUTTER)).toEqual([]);
  });
});
