import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CompanionEngine } from "../src/server/engine.js";
import { createLiveDemoSession } from "../src/server/demo.js";
import { startSideviewServer, type SideviewHttpServer } from "../src/server/server.js";
import { probePreviewUrl } from "../src/server/observers/devServerDetector.js";
import type { NodeSnippetResponse, VisualState } from "../src/shared/types.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startMockAppServer(headers: Record<string, string> = {}): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html", ...headers });
    res.end("<html><body><h1>Live App</h1></body></html>");
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanups.push(close);
  return { url: `http://127.0.0.1:${port}`, close };
}

describe("Sideview end-to-end integration", () => {
  it("detects blocked X-Frame-Options honestly via preview probe", async () => {
    const blockedApp = await startMockAppServer({ "X-Frame-Options": "DENY" });
    const probe = await probePreviewUrl(blockedApp.url);
    expect(probe.reachable).toBe(true);
    expect(probe.embeddable).toBe(false);
    expect(probe.blockReason).toContain("X-Frame-Options: DENY");
  });

  it("tracks a simulated full-stack agent session end-to-end over HTTP API", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sideview-e2e-"));
    cleanups.push(async () => fs.rmSync(repo, { recursive: true, force: true }));

    const mockFrontend = await startMockAppServer();

    const engine = new CompanionEngine({
      rootDir: repo,
      port: 0,
      previewUrl: mockFrontend.url,
      enableAgentContext: false,
      decisionCooldownMs: 0,
    });
    await engine.start();
    cleanups.push(() => engine.stop());

    const httpSrv: SideviewHttpServer = await startSideviewServer({ engine, port: 0 });
    cleanups.push(() => httpSrv.close());

    // Set manual goal via POST /api/control
    const goalRes = await fetch(`${httpSrv.url}/api/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "set_goal", goal: "Add instant product search" }),
    });
    expect(goalRes.status).toBe(200);
    const goalState = (await goalRes.json()) as VisualState;
    expect(goalState.headline).toBe("Instant Product Search");

    // Step 1: Agent creates DB schema + ranking logic + Search API
    const write = (rel: string, content: string) => {
      const abs = path.join(repo, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
      return { relativePath: rel, absolutePath: abs, kind: "create" as const, timestamp: Date.now() };
    };

    const batch1 = [
      write("prisma/schema.prisma", "model Product { id String @id }"),
      write("src/services/searchRanker.ts", "export const rank = (prisma: any) => prisma.product.findMany();"),
      write(
        "src/api/search.ts",
        'import { rank } from "../services/searchRanker";\nexport const setup = (app: any) => app.get("/api/search", () => rank({}));'
      ),
    ];
    const state1 = await engine.handleFileBatch(batch1);
    expect(state1.activeMode).toBe("blueprint");
    expect(state1.blueprint.nodes.length).toBe(3);
    expect(state1.blueprint.edges.length).toBe(2);

    // Step 2: Agent builds Search UI screen -> auto-navigates live preview to /search and switches to preview
    const batch2 = [
      write(
        "src/pages/Search.tsx",
        'export function Search() { fetch("/api/search"); return <div>Search</div>; }'
      ),
      write("src/styles/search.css", ".search { color: white; }"),
    ];
    const state2 = await engine.handleFileBatch(batch2);
    expect(state2.preview.activeRoute).toBe("/search");
    expect(state2.preview.embeddable).toBe(true);
    expect(state2.activeMode).toBe("preview");

    // Step 3: Agent produces verified before/after benchmark -> unlocks Speed view
    const benchEv = write(
      "benchmarks/search.bench.json",
      JSON.stringify({ name: "Search latency", before: 148, after: 34, unit: "ms", samples: 100, variancePercent: 2.5 })
    );
    const state3 = await engine.handleFileBatch([benchEv]);
    expect(state3.speed.available).toBe(true);
    expect(state3.activeMode).toBe("speed");
    expect(state3.speed.latest?.improved).toBe(true);

    // Verify GET /api/state returns identical live state + recorded story moments
    const fetched = (await (await fetch(`${httpSrv.url}/api/state`)).json()) as VisualState;
    expect(fetched.activeMode).toBe("speed");
    expect(fetched.blueprint.nodes.length).toBe(4);
    expect(fetched.moments.length).toBeGreaterThanOrEqual(2);

    // Verify safe read-only /api/node-snippet and path-traversal rejection
    const snippetRes = await fetch(`${httpSrv.url}/api/node-snippet?file=src/api/search.ts`);
    expect(snippetRes.status).toBe(200);
    const snippet = (await snippetRes.json()) as NodeSnippetResponse;
    expect(snippet.code).toContain("/api/search");

    const traversalRes = await fetch(`${httpSrv.url}/api/node-snippet?file=../../etc/passwd`);
    expect(traversalRes.status).toBe(404);

    // Verify runtime translator config endpoint
    const cfgRes = await fetch(`${httpSrv.url}/api/settings/translator`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "rules" }),
    });
    expect(cfgRes.status).toBe(200);
    const cfgState = (await cfgRes.json()) as VisualState;
    expect(cfgState.translator.mode).toBe("rules");
  });

  it("runs the built-in live demo session cleanly through Data -> Blueprint -> Preview -> Speed", async () => {
    const demo = await createLiveDemoSession();
    cleanups.push(() => demo.stop());

    const engine = new CompanionEngine({
      rootDir: demo.rootDir,
      port: 0,
      previewUrl: demo.previewUrl,
      enableAgentContext: false,
      decisionCooldownMs: 0,
      demoMode: true,
    });
    await engine.start();
    cleanups.push(() => engine.stop());

    await demo.startLoop(engine);
    const server = await startSideviewServer({ engine, port: 0 });
    cleanups.push(() => server.close());
    expect((await fetch(server.url + "/api/ollama-models")).status).toBe(403);
    expect((await fetch(demo.previewUrl + "/api/search?q=studio")).status).toBe(404);
    expect(engine.getState().demoStep?.source).toContain("model Product");
    expect(engine.getState().dataModel.entities.length).toBe(2);
    expect(engine.getState().activeMode).toBe("data");

    // Stage 2 (parallel services -> Blueprint)
    await demo.advance();
    expect(engine.getState().activeMode).toBe("blueprint");

    // Stage 3 (API endpoint using @/ alias -> Blueprint connected)
    await demo.advance();
    expect(engine.getState().blueprint.edges.length).toBeGreaterThanOrEqual(3);

    const search = await fetch(demo.previewUrl + "/api/search?q=studio");
    expect(await search.json()).toMatchObject({ items: [{ title: "Studio Pro Headphones" }] });
    expect((await fetch(demo.previewUrl + "/api/suggestions?q=studio")).status).toBe(404);

    // Stage 4 (Search UI -> Live Preview on /search)
    await demo.advance();
    expect(engine.getState().activeMode).toBe("preview");
    expect(engine.getState().preview.activeRoute).toBe("/search");

    // Stage 5 (Full-stack connected -> Blueprint)
    await demo.advance();
    expect(engine.getState().activeMode).toBe("blueprint");

    expect(await (await fetch(demo.previewUrl + "/api/suggestions?q=studio")).json())
      .toEqual({ titles: ["Studio Pro Headphones"] });

    // Stage 6 (Benchmark -> Speed view)
    await demo.advance();
    expect(engine.getState().activeMode).toBe("speed");
    expect(engine.getState().speed.latest?.improved).toBe(true);
    await demo.restart();
    const reset = engine.getState();
    expect(reset).toMatchObject({ activeMode: "data", demoStep: { index: 1 }, speed: { latest: null } });
    expect(reset.moments.every((moment) => moment.mode === "data")).toBe(true);
    expect((await fetch(demo.previewUrl + "/api/search?q=studio")).status).toBe(404);
    await Promise.all([demo.advance(), demo.advance()]);
    expect(engine.getState().demoStep?.index).toBe(3);
  });
});
