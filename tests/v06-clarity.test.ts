import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RepoAnalyzer, type RepoGraphSnapshot } from "../src/server/analyzer/index.js";
import { buildProjectOverview, MAX_TITLE_LENGTH, type ProjectOverview } from "../src/server/analyzer/overview.js";
import { toFriendlyNodeLabel } from "../src/server/brain/plainEnglish.js";
import { CompanionEngine } from "../src/server/engine.js";
import { AgentContextObserver, type ContextAdapter } from "../src/server/observers/agentContext.js";
import { readProjectMetadata } from "../src/server/observers/projectMetadata.js";
import { startSideviewServer, type SideviewHttpServer } from "../src/server/server.js";
import type { ControlCommand, NodeSnippetResponse, VisualState } from "../src/shared/types.js";
import { createRepo, type FixtureRepo } from "./fixtures/builders.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tempRepo(files: Record<string, string>): FixtureRepo {
  const repo = createRepo("v06", files);
  cleanups.push(repo.cleanup);
  return repo;
}

function analyze(files: Record<string, string>): RepoGraphSnapshot {
  return new RepoAnalyzer(tempRepo(files).rootDir).indexAll();
}

const filesOf = (snapshot: RepoGraphSnapshot) => [...new Set([...snapshot.nodes.values()].map((n) => n.filePath))].sort();
const kindOf = (snapshot: RepoGraphSnapshot, file: string) =>
  [...snapshot.nodes.values()].filter((n) => n.filePath === file).map((n) => n.kind);

/** Links as "from.ts -> to.ts", which is what the drawing is about. */
const linksOf = (snapshot: RepoGraphSnapshot) =>
  [
    ...new Set(
      snapshot.edges.map((e) => `${snapshot.nodes.get(e.from)!.filePath} -> ${snapshot.nodes.get(e.to)!.filePath}`)
    ),
  ].sort();

const areaLinks = (overview: ProjectOverview) => {
  const labels = new Map(overview.areas.map((a) => [a.id, a.label]));
  return overview.edges.map((e) => `${labels.get(e.from)} -> ${labels.get(e.to)}`);
};

const component = (name: string, body = "") => `export function ${name}() { ${body} return <div>${name}</div>; }\n`;

describe("project name and description", () => {
  /** The folder name is part of what is tested, so it is created inside a throwaway parent. */
  function folder(name: string, files: Record<string, string>): string {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "sideview-v06-meta-"));
    cleanups.push(() => fs.rmSync(parent, { recursive: true, force: true }));
    const root = path.join(parent, name);
    fs.mkdirSync(root);
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }
    return root;
  }

  it("prefers package.json and makes its name readable", () => {
    const root = folder("checkout", {
      "package.json": JSON.stringify({ name: "@acme/order-desk", description: "Takes orders at the counter" }),
      "README.md": "# Something Else\n\nAnother description of the project.\n",
    });
    expect(readProjectMetadata(root)).toEqual({ name: "Order Desk", description: "Takes orders at the counter" });
  });

  it.each([
    ["manifest.webmanifest", { name: "Buddy", description: "Someone to talk to" }],
    ["app.json", { expo: { name: "Buddy", description: "Someone to talk to" } }],
  ])("falls back to %s", (file, content) => {
    const root = folder("some-folder", { [file]: JSON.stringify(content) });
    expect(readProjectMetadata(root)).toEqual({ name: "Buddy", description: "Someone to talk to" });
  });

  it("reads the first real sentence of a README and skips badges, HTML and code", () => {
    const root = folder("some-folder", {
      "README.md": [
        '<p align="center"><img src="logo.png"></p>',
        "",
        "# Loftmates",
        "",
        "[![CI](https://ci.example/badge.svg)](https://ci.example)",
        "",
        "```sh",
        "npm install loftmates",
        "```",
        "",
        "Friends share an apartment and put their phones away. It runs on iOS and Android.",
      ].join("\n"),
    });
    expect(readProjectMetadata(root)).toEqual({
      name: "Loftmates",
      description: "Friends share an apartment and put their phones away",
    });
  });

  it("never returns a description that is too long for the header", () => {
    const root = folder("some-folder", { "README.md": `# Tool\n\n${"A very long sentence that goes on ".repeat(12)}.\n` });
    expect((readProjectMetadata(root).description ?? "").length).toBeLessThanOrEqual(115);
  });

  it("uses the folder name last, without the prefix of a scratch folder", () => {
    expect(readProjectMetadata(folder("photo-sorter", {}))).toEqual({ name: "Photo Sorter", description: null });
    const scratch = readProjectMetadata(folder("2026-12-22-plan-i-want-to-build-20f4475a", {})).name;
    expect(scratch).not.toMatch(/2026|20f4475a/i);
    expect(scratch.length).toBeGreaterThan(0);
    // The prefix only goes when nothing else is known, never from a name the author chose
    const named = folder("2026-12-22-plan-i-want-to-build-20f4475b", { "package.json": '{"name":"sideview"}' });
    expect(readProjectMetadata(named).name).toBe("Sideview");
  });

  it("survives broken files", () => {
    const root = folder("photo-sorter", { "package.json": "{ not json", "app.json": "[]", "README.md": "" });
    expect(readProjectMetadata(root)).toEqual({ name: "Photo Sorter", description: null });
  });
});

describe("what belongs to the app", () => {
  it("leaves out tests, docs, review tools and test harnesses at any depth and in any case", () => {
    const page = component("Page");
    const snapshot = analyze({
      "src/App.tsx": component("App"),
      "docs/social-game/review.html": "<html><body>Review</body></html>",
      "tests/fixtures/builders.ts": "export function createRepo() { return 1; }",
      "app/src/uiReview/UiReviewControl.tsx": page,
      "stripe-test-harness/src/SetupOnlyApp.tsx": page,
      "supabase/local/drill/pause.sql": "create table public.pause (id int);",
      "packages/ui/Storybook/Shelf.tsx": page,
      "src/__tests__/helper.ts": "export function helper() { return 1; }",
      "src/Button.stories.tsx": page,
      "src/price.spec.ts": "export function price() { return 1; }",
    });
    expect(filesOf(snapshot)).toEqual(["src/App.tsx"]);
  });

  it("keeps real folders whose names only look similar", () => {
    const snapshot = analyze({
      "src/testimonials/Quotes.tsx": component("Quotes"),
      "src/documents/Archive.tsx": component("Archive"),
      "app/archive/page.tsx": component("ArchivePage"),
    });
    expect(filesOf(snapshot)).toHaveLength(3);
  });
});

describe("naming and classifying files", () => {
  it("recognises tRPC by code, not by words inside a string", () => {
    const snapshot = analyze({
      "src/detector.ts": 'export function detect(source: string) { return /publicProcedure|createTRPCRouter/.test(source) || source.includes("initTRPC"); }\n',
      "src/router.ts":
        'import { publicProcedure, createTRPCRouter } from "./trpc";\nexport const searchRouter = createTRPCRouter({ products: publicProcedure.query(() => []) });\n',
    });
    expect(kindOf(snapshot, "src/detector.ts")).toEqual(["logic"]);
    expect(new Set(kindOf(snapshot, "src/router.ts"))).toEqual(new Set(["api"]));
  });

  it("names a file after itself, its default export or its class, never after its first helper", () => {
    const snapshot = analyze({
      "src/tsAnalyzer.ts":
        "export function friendlyFieldName(name: string) { return name; }\nexport function analyzeTypeScriptFile() { return friendlyFieldName('x'); }\n",
      "src/BlueprintView.tsx": `export const gap = () => 4;\n${component("Blueprint")}`,
      "src/engine.ts": "export function isDrawn() { return true; }\nexport class CompanionEngine {}\n",
      "src/cart.ts": "export function helper() { return 1; }\nexport default function computeCart() { return helper(); }\n",
    });
    const nameOf = (file: string) => [...snapshot.nodes.values()].find((n) => n.filePath === file)!;
    expect(toFriendlyNodeLabel(nameOf("src/tsAnalyzer.ts")).label).not.toMatch(/Friendly|API/);
    expect(nameOf("src/tsAnalyzer.ts").technicalName).toBe("tsAnalyzer");
    expect(nameOf("src/BlueprintView.tsx").technicalName).toBe("Blueprint");
    expect(nameOf("src/engine.ts").technicalName).toBe("CompanionEngine");
    expect(nameOf("src/cart.ts").technicalName).toBe("computeCart");
  });

  it("finds plain Node routes and connects a live event stream to them", () => {
    const snapshot = analyze({
      "src/server.ts": `import http from "node:http";
export function start() {
  return http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://localhost");
    if (reqUrl.pathname === "/api/state") return res.end("{}");
    if (reqUrl.pathname === "/api/events" && req.method === "GET") return res.end();
    const pathname = reqUrl.pathname;
    if (pathname === "/v1/traces" && req.method === "POST") return res.end();
    if (pathname.startsWith("/api/files/")) return res.end();
  });
}
`,
      "src/useLiveState.ts": 'export function useLiveState() { return new EventSource("/api/events"); }\n',
    });
    const routes = [...snapshot.nodes.values()].filter((n) => n.kind === "api").map((n) => n.routePath);
    expect(routes).toEqual(expect.arrayContaining(["/api/state", "/api/events", "/v1/traces"]));
    const stream = snapshot.edges.find((e) => snapshot.nodes.get(e.from)?.filePath === "src/useLiveState.ts")!;
    expect(snapshot.nodes.get(stream.to)).toMatchObject({ filePath: "src/server.ts", routePath: "/api/events" });
  });

  it("follows the scripts of a page without a build step", () => {
    const snapshot = analyze({
      "index.html": `<html><body>
  <script src="https://cdn.example.com/app.js"></script>
  <script src="//cdn.example.com/live.js"></script>
  <script src="app.js"></script>
  <script type="module" src="/live.js?v=3"></script>
</body></html>`,
      "app.js": 'import { load } from "./store.js";\ndocument.querySelector("main").textContent = load();\n',
      "live.js": "export class LiveCall { start() {} }\n",
      "store.js": 'export function load() { return localStorage.getItem("name"); }\n',
    });
    expect(linksOf(snapshot)).toEqual(["app.js -> store.js", "index.html -> app.js", "index.html -> live.js"]);
  });

  it("reads table names without their schema", () => {
    const { entities } = analyze({
      "supabase/migrations/001_init.sql": `create table if not exists public.lofts (id uuid primary key, name text);
CREATE TABLE "public"."members" ("id" uuid primary key, "loft_id" uuid references public.lofts(id));
`,
    });
    expect(entities.map((e) => e.name).sort()).toEqual(["lofts", "members"]);
    expect(entities.find((e) => e.name === "members")!.relations).toHaveLength(1);
  });

  it.each([
    ["ios/HomeView.swift", "struct HomeView: View { }", "ui", "HomeView"],
    ["ios/LoftApp.swift", "@main struct LoftApp: App { }", "ui", "LoftApp"],
    ["ios/PushService.swift", "final class PushService { }", "api", "PushService"],
    ["ios/ProfileStore.swift", "class ProfileStore { }", "db", "ProfileStore"],
    ["ios/Clock.swift", "struct Clock { let start: Int }", "logic", "Clock"],
    ["android/MainActivity.kt", "class MainActivity : ComponentActivity() { }", "ui", "MainActivity"],
    ["android/SyncClient.kt", "class SyncClient { }", "api", "SyncClient"],
    ["android/LoftDao.kt", "interface LoftDao { }", "db", "LoftDao"],
    ["android/Scoring.kt", "object Scoring { }", "logic", "Scoring"],
  ])("sorts %s", (file, source, kind, name) => {
    const nodes = [...analyze({ [file]: source }).nodes.values()];
    expect(nodes.map((n) => [n.kind, n.technicalName])).toEqual([[kind, name]]);
  });
});

/** A small shop with a separate interface, server and database, big enough for an overview. */
const SHOP = {
  "package.json": JSON.stringify({ name: "corner-shop", description: "Sells things around the corner" }),
  "src/client/App.tsx": `import { ProductList } from "./ProductList";\nimport { CartPanel } from "./CartPanel";\nexport function App() { return <><ProductList /><CartPanel /></>; }\n`,
  "src/client/ProductList.tsx": component("ProductList", 'fetch("/api/products");'),
  "src/client/CartPanel.tsx": component("CartPanel", 'fetch("/api/orders", { method: "POST" });'),
  "src/server/server.ts": `import express from "express";
import { computePrice } from "./pricing/price";
import { loadProducts } from "../db/products";
const app = express();
app.get("/api/products", async (_req, res) => res.json(await loadProducts()));
app.post("/api/orders", (_req, res) => res.json(computePrice(1)));
`,
  "src/server/pricing/price.ts": 'import { applyDiscount } from "./discount";\nexport function computePrice(n: number) { return applyDiscount(n); }\n',
  "src/server/pricing/discount.ts": "export function applyDiscount(n: number) { return n * 0.9; }\n",
  "src/db/products.ts": `import { pgTable, text } from "drizzle-orm/pg-core";
export const products = pgTable("products", { id: text("id").primaryKey(), title: text("title") });
export async function loadProducts() { return [products]; }
`,
};

/** Rules every overview has to follow, whatever project it describes. */
function expectReadable(overview: ProjectOverview, snapshot: RepoGraphSnapshot): void {
  expect(overview.areas.length).toBeGreaterThanOrEqual(2);
  expect(overview.areas.length).toBeLessThanOrEqual(5);
  expect(new Set(overview.areas.map((a) => a.label)).size).toBe(overview.areas.length);
  expect(new Set(overview.areas.map((a) => a.id)).size).toBe(overview.areas.length);

  const layers = ["ui", "api", "logic", "db"];
  const order = overview.areas.map((a) => layers.indexOf(a.kind));
  expect(order).toEqual([...order].sort((a, b) => a - b));

  for (const area of overview.areas) {
    expect(area.label.length).toBeGreaterThan(0);
    expect(area.label.length).toBeLessThanOrEqual(MAX_TITLE_LENGTH);
    expect(area.subtitle).toMatch(new RegExp(`^\\S.* · ${area.memberCount} files?$`));
    expect(area.subtitle).not.toMatch(/core rules|processing/i);
    expect(area.memberFiles).toEqual([...area.memberFiles].sort());
    expect(area.memberFiles).toHaveLength(Math.min(area.memberCount, 20));
    expect(area.memberFiles).toContain(area.filePath);
  }
  // Every file is counted exactly once
  const total = overview.areas.reduce((sum, a) => sum + a.memberCount, 0);
  expect(total).toBe(filesOf(snapshot).length);
  expect(overview.fileCount).toBe(total);

  // Every connection stands for at least one real link, and every real link between areas is drawn
  const areaOf = new Map(overview.areas.flatMap((a) => a.memberNodeIds.map((id) => [id, a.id] as const)));
  const pair = (a: string, b: string) => [a, b].sort().join(" + ");
  const real = new Set<string>();
  const directed = new Set<string>();
  for (const e of snapshot.edges) {
    const [from, to] = [areaOf.get(e.from)!, areaOf.get(e.to)!];
    if (from === to) continue;
    real.add(pair(from, to));
    directed.add(`${from}->${to}`);
  }
  expect(overview.edges.map((e) => pair(e.from, e.to)).sort()).toEqual([...real].sort());
  for (const e of overview.edges) expect(directed).toContain(`${e.from}->${e.to}`);
}

function overviewOf(files: Record<string, string>, description: string | null = null) {
  const snapshot = analyze(files);
  const overview = buildProjectOverview(snapshot, { name: "Corner Shop", description });
  expectReadable(overview, snapshot);
  return overview;
}

describe("project overview", () => {
  it("sorts a full-stack app into areas and sums up the links between them", () => {
    const overview = overviewOf(SHOP);
    expect(overview.areas.map((a) => [a.label, a.kind, a.memberCount])).toEqual([
      ["Interface", "ui", 3],
      ["Server", "api", 3],
      ["Database", "db", 1],
    ]);
    expect(areaLinks(overview)).toEqual(["Interface -> Server", "Server -> Database"]);
    expect(overview.areas[0].memberFiles).toEqual([
      "src/client/App.tsx",
      "src/client/CartPanel.tsx",
      "src/client/ProductList.tsx",
    ]);
    expect(overview.areas[0].subtitle).toContain("Product List");
    expect(overview.caption).toBe("3 areas across 7 files — click any block to explore");
  });

  it("describes the project in its own words when it has any", () => {
    expect(overviewOf(SHOP, "Sells things around the corner").caption).toBe("Sells things around the corner");
  });

  it("separates API routes from pages in a Next.js project", () => {
    const overview = overviewOf({
      "app/page.tsx": 'import { Card } from "../components/Card";\nexport default function Home() { return <Card />; }\n',
      "app/checkout/page.tsx": `export default function CheckoutPage() { fetch("/api/orders", { method: "POST" }); return <p />; }\n`,
      "app/api/orders/route.ts": 'import { prisma } from "../../../lib/db";\nexport async function POST() { return prisma.order.create({}); }\n',
      "components/Card.tsx": component("Card"),
      "components/Header.tsx": component("Header"),
      "lib/db.ts": 'import { PrismaClient } from "@prisma/client";\nexport const prisma = new PrismaClient();\n',
      "prisma/schema.prisma": "model Order {\n  id Int @id\n}\n",
    });
    expect(overview.areas.map((a) => a.kind)).toEqual(expect.arrayContaining(["ui", "api", "db"]));
    expect(areaLinks(overview)).toContain("App Screens -> API");
  });

  it("keeps the apps of a monorepo apart and gathers its many packages", () => {
    const files: Record<string, string> = { "package.json": '{"name":"acme","workspaces":["apps/*","packages/*"]}' };
    for (const app of ["web", "admin"]) {
      files[`apps/${app}/package.json`] = `{"name":"@acme/${app}"}`;
      for (const page of ["Home", "Orders", "Users"]) {
        files[`apps/${app}/src/pages/${page}.tsx`] = `import { Button } from "@acme/ui";\nexport function ${page}() { return <Button />; }\n`;
      }
    }
    files["packages/ui/package.json"] = '{"name":"@acme/ui","main":"src/index.tsx"}';
    files["packages/ui/src/index.tsx"] = component("Button");
    for (const name of ["config", "logger", "email", "analytics", "dates", "money"]) {
      files[`packages/${name}/package.json`] = `{"name":"@acme/${name}","main":"src/index.ts"}`;
      files[`packages/${name}/src/index.ts`] = `export function ${name}Main() { return 1; }\n`;
    }
    const overview = overviewOf(files);
    const labels = overview.areas.map((a) => a.label);
    expect(labels).toEqual(expect.arrayContaining(["Web App", "Admin App"]));
    // The shared button belongs to neither app
    expect(areaLinks(overview)).not.toContain("Web App -> Admin App");
    expect(areaLinks(overview)).not.toContain("Admin App -> Web App");
  });

  it("tells iOS and Android apart even inside shared feature folders", () => {
    const files: Record<string, string> = {
      "scoring/week.mts": "export function week() { return 1; }\n",
      "scoring/standings.mts": 'import { week } from "./week.mts";\nexport function standings() { return week(); }\n',
      // A check that lives next to the native code but only works with the scoring rules
      "native/social/compare.mts": 'import { standings } from "../../scoring/standings.mts";\nexport const result = () => standings();\n',
      "supabase/migrations/001.sql": "create table public.lofts (id uuid primary key);\ncreate table public.members (id uuid primary key);\n",
    };
    for (const name of ["Home", "Week", "Friends"]) {
      files[`native/social/apple/${name}View.swift`] = `import SwiftUI\nstruct ${name}View: View { }\n`;
      files[`native/social/android/${name}Screen.kt`] = `import androidx.compose.runtime.Composable\nclass ${name}Screen { }\n`;
    }
    const overview = overviewOf(files);
    expect(overview.areas.map((a) => a.label).sort()).toEqual(["Android App", "Scoring", "Supabase Database", "iOS App"].sort());
    expect(areaLinks(overview)).toEqual([]);
  });

  it.each([
    ["Python", { "app/main.py": "from fastapi import FastAPI\nfrom app.routers import items\napp = FastAPI()\n@app.get('/health')\ndef health():\n    return 1\n", "app/models.py": "class Item(Base):\n    __tablename__ = 'items'\n    id = Column(Integer)\n", "app/routers/items.py": "from fastapi import APIRouter\nrouter = APIRouter()\n@router.get('/items')\ndef items():\n    return 1\n", "app/routers/users.py": "from fastapi import APIRouter\nrouter = APIRouter()\n@router.get('/users')\ndef users():\n    return 1\n", "app/services/mail.py": "def send():\n    return 1\n" }],
    ["Go", { "go.mod": "module acme.dev/svc\n", "cmd/server/main.go": 'package main\nimport "acme.dev/svc/internal/handlers"\nfunc main() { handlers.Run() }\n', "internal/handlers/orders.go": 'package handlers\nimport "acme.dev/svc/internal/billing"\nfunc Run() { http.HandleFunc("/api/orders", h); billing.Charge() }\n', "internal/billing/invoice.go": "package billing\nfunc Charge() {}\n", "internal/auth/token.go": "package auth\nfunc Verify() {}\n" }],
    ["Rust", { "src/main.rs": "mod parser;\nfn main() { parser::run(); }\n", "src/parser.rs": "pub fn run() {}\n", "src/render.rs": "use crate::parser;\npub fn draw() {}\n", "src/watch.rs": "pub fn watch() {}\n", "src/cache.rs": "pub fn get() {}\n" }],
    ["one flat folder", Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`step${i}.py`, i ? "import step0\ndef go():\n    return 1\n" : "def base():\n    return 1\n"]))],
  ] as Array<[string, Record<string, string>]>)("describes a project in %s", (_name, files) => {
    overviewOf(files);
  });

  it("always comes out the same for the same project", () => {
    const pick = (o: ProjectOverview) => o.areas.map((a) => [a.id, a.label, a.subtitle, a.filePath]);
    expect(pick(overviewOf(SHOP))).toEqual(pick(overviewOf(Object.fromEntries(Object.entries(SHOP).reverse()))));
  });
});

describe("choosing between overview and active files", () => {
  async function open(files: Record<string, string>, enableTraces = false) {
    const repo = tempRepo(files);
    const engine = new CompanionEngine({ rootDir: repo.rootDir, port: 0, enableAgentContext: false, enableTraces, decisionCooldownMs: 0 });
    await engine.start();
    cleanups.push(() => engine.stop());
    const server: SideviewHttpServer = await startSideviewServer({ engine, port: 0 });
    cleanups.push(() => server.close());
    const control = async (command: ControlCommand) =>
      (await (
        await fetch(`${server.url}/api/control`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(command),
        })
      ).json()) as VisualState;
    /** Saves a file and reports it the way the file watcher does. */
    const save = (relativePath: string, content: string) => {
      const absolutePath = path.join(repo.rootDir, relativePath);
      fs.writeFileSync(absolutePath, content);
      return engine.handleFileBatch([{ relativePath, absolutePath, kind: "update", timestamp: Date.now() }]);
    };
    return { engine, server, control, save };
  }

  const editedPrice = 'import { applyDiscount } from "./discount";\nexport function computePrice(n: number) { return applyDiscount(n) + 1; }\n';

  it("opens an existing project with its name, its description and its areas", async () => {
    const { engine } = await open(SHOP);
    const state = engine.getState();
    expect(state).toMatchObject({
      projectName: "Corner Shop",
      headline: "Corner Shop",
      caption: "Sells things around the corner",
      tone: "idle",
      blueprint: { scope: "overview" },
      control: { blueprintScope: "auto" },
    });
    expect(state.blueprint.nodes.map((n) => [n.label, n.memberCount])).toContainEqual(["Interface", 3]);
    expect(state.blueprint.totalRepoNodes).toBeGreaterThan(6);
    // Nothing is new just because Sideview was opened
    expect(state.blueprint.nodes.every((n) => n.diffStatus === "unchanged")).toBe(true);
    expect(state.moments).toEqual([]);
  });

  it("switches by hand through the control endpoint and back with Auto", async () => {
    const { control } = await open(SHOP);
    const active = await control({ action: "set_blueprint_scope", blueprintScope: "active" });
    expect(active.blueprint.scope).toBe("active");
    expect(active.control.blueprintScope).toBe("active");
    expect(active.blueprint.nodes.every((n) => n.memberFiles === undefined)).toBe(true);
    expect(active.headline).toBe("Corner Shop");

    const overview = await control({ action: "set_blueprint_scope", blueprintScope: "overview" });
    expect(overview.blueprint.scope).toBe("overview");

    await control({ action: "set_blueprint_scope", blueprintScope: "active" });
    const auto = await control({ action: "set_auto" });
    expect(auto.control).toMatchObject({ blueprintScope: "auto", autoFollow: true });
    expect(auto.blueprint.scope).toBe("overview");

    const nonsense = { action: "set_blueprint_scope", blueprintScope: "everything" } as unknown as ControlCommand;
    expect((await control(nonsense)).control.blueprintScope).toBe("auto");
  });

  it("shows the files being edited", async () => {
    const { engine, save } = await open(SHOP);
    const editing = await save("src/server/pricing/price.ts", editedPrice);
    expect(editing.blueprint.scope).toBe("active");
    expect(editing.blueprint.nodes.find((n) => n.filePath.endsWith("price.ts"))!.status).toBe("building");

  });

  it("settles back into the overview once the latest edit is two minutes old", async () => {
    const { engine } = await open(SHOP);
    // Reported as almost two minutes old, without touching the file, so the real watcher stays quiet
    const relativePath = "src/server/pricing/price.ts";
    const timestamp = Date.now() - 2 * 60 * 1000 + 600;
    await engine.handleFileBatch([
      { relativePath, absolutePath: path.join(engine.rootDir, relativePath), kind: "update", timestamp },
    ]);
    expect(engine.getState().blueprint.scope).toBe("active");
    await expect.poll(() => engine.getState().blueprint.scope, { timeout: 4000 }).toBe("overview");
    expect(engine.getState().headline).toBe("Corner Shop");
  });

  it("marks the area being edited when the overview was chosen by hand", async () => {
    const { control, save } = await open(SHOP);
    await control({ action: "set_blueprint_scope", blueprintScope: "overview" });
    const state = await save("src/server/pricing/price.ts", editedPrice);
    expect(state.blueprint.scope).toBe("overview");
    expect(state.blueprint.nodes.filter((n) => n.status === "building").map((n) => n.label)).toEqual(["Server"]);
    expect(state.blueprint.nodes.map((n) => [n.label, n.diffStatus])).toContainEqual(["Server", "updated"]);
    expect(state.blueprint.nodes.map((n) => [n.label, n.diffStatus])).toContainEqual(["Interface", "unchanged"]);
    expect(state.caption).toMatch(/Server/);
  });

  it("does not mistake a branch name for the project while nobody is working", async () => {
    const repo = tempRepo(SHOP);
    // Stands in for the agents and branches on the machine running the tests
    const onBranch: ContextAdapter = {
      name: "git",
      read: () => ({ prompt: "coupon codes", focusFiles: [], updatedAt: Date.now() }),
    };
    // Start from the isolated fixture. No session adapter may run in this test.
    const engine = new CompanionEngine({
      rootDir: repo.rootDir, port: 0, decisionCooldownMs: 0, enableAgentContext: true, contextAdapters: [onBranch],
    });
    await engine.start();
    cleanups.push(() => engine.stop());
    expect(engine.getState()).toMatchObject({
      headline: "Corner Shop",
      caption: "Sells things around the corner",
      blueprint: { scope: "overview" },
      agentContext: { source: "git", prompt: "coupon codes" },
    });

    const event = repo.write("src/server/pricing/price.ts", editedPrice);
    expect(await engine.handleFileBatch([event])).toMatchObject({
      headline: "Coupon Codes",
      blueprint: { scope: "active" },
    });
  });

  it("reads a goal from a branch without the name of the agent that created it", async () => {
    const repo = tempRepo({ "a.txt": "a" });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo.rootDir, stdio: "ignore" });
    git("init", "-q", "-b", "claude/coupon-codes");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "Start");
    const observer = new AgentContextObserver({ rootDir: repo.rootDir, enabled: true });
    observer["adapters"].splice(0, 4);
    // Git gets a short time limit, so a busy machine may need a second try
    await expect.poll(() => observer.read(true), { timeout: 4000 }).toMatchObject({ source: "git", prompt: "coupon codes" });
  });

  it("draws a small project file by file", async () => {
    const { engine } = await open({
      "package.json": '{"name":"tiny-tool"}',
      "src/a.ts": "export function first() { return 1; }\n",
      "src/b.ts": "export function second() { return 2; }\n",
      "src/c.ts": "export function third() { return 3; }\n",
    });
    const state = engine.getState();
    expect(state.blueprint.scope).toBe("active");
    expect(state.headline).toBe("Tiny Tool");
    expect(state.caption).toBe("Showing 3 files in this project");
  });

  it("only says that something flows through when a connection really leads there", async () => {
    const connected = await open({
      "src/Shop.tsx": 'import { price } from "./price";\nexport function Shop() { return <p>{price()}</p>; }\n',
      "src/price.ts": 'import { products } from "./products";\nexport function price() { return products; }\n',
      "src/products.ts": 'import { pgTable, text } from "drizzle-orm/pg-core";\nexport const products = pgTable("products", { id: text("id") });\n',
    });
    expect(connected.engine.getState().caption).toBe("Shop Screen flows through to Products Data");

    // Linked in part, but nothing leads from the first block to the last one
    const { engine } = await open({
      "src/Shop.tsx": component("Shop"),
      "src/price.ts": 'import { tax } from "./tax";\nexport function price() { return tax(); }\n',
      "src/tax.ts": "export function tax() { return 1; }\n",
    });
    expect(engine.getState().blueprint.edges).toHaveLength(1);
    expect(engine.getState().caption).toBe("Showing 3 files in this project");
  });

  it("shows live traffic on the areas it passes through", async () => {
    const { engine } = await open(SHOP, true);
    const now = BigInt(Date.now()) * 1_000_000n;
    engine.ingestOtlpTraces({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "t1",
                  spanId: "s1",
                  name: "GET /api/products",
                  kind: 2,
                  startTimeUnixNano: String(now - 5_000_000n),
                  endTimeUnixNano: String(now),
                  attributes: [
                    { key: "http.request.method", value: { stringValue: "GET" } },
                    { key: "http.route", value: { stringValue: "/api/products" } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const observed = engine.getState().blueprint.nodes.filter((n) => n.evidence === "observed");
    expect(observed.map((n) => n.label)).toEqual(["Server"]);
  });

  it("previews every file of an area", async () => {
    const { engine, server } = await open(SHOP);
    for (const node of engine.getState().blueprint.nodes) {
      for (const file of node.memberFiles!) {
        const res = await fetch(`${server.url}/api/node-snippet?file=${encodeURIComponent(file)}`);
        expect(((await res.json()) as NodeSnippetResponse).filePath).toBe(file);
      }
    }
  });
});
