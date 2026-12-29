import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createActivityDemo } from "../src/server/activityDemo.js";
import { createLiveDemoSession, type DemoSession } from "../src/server/demo.js";
import { CompanionEngine } from "../src/server/engine.js";
import { findLocalChromiumPath } from "../src/server/observers/visualSnapshot.js";
import { startSideviewServer, type SideviewHttpServer } from "../src/server/server.js";
import type { ViewMode } from "../src/shared/types.js";
import { createRepo } from "./fixtures/builders.js";

/**
 * Drives the built UI in a real browser against a real engine, server and demo project.
 * Uses a Chrome that is already installed (or PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH); nothing is downloaded.
 */
const WIDTHS = [320, 360, 420, 1280] as const;
const VIEW_KEYS: Array<[key: string, mode: ViewMode]> = [
  ["1", "blueprint"],
  ["2", "preview"],
  ["3", "data"],
  ["4", "speed"],
];
const TEST_TIMEOUT = 60_000;
const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");
const PROJECT_CACHE_DIR = path.join(PROJECT_ROOT, ".sideview-cache");

const executablePath = findLocalChromiumPath();

function newestFileTime(dir: string): number {
  return Math.max(
    ...fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => fs.statSync(path.join(entry.parentPath, entry.name)).mtimeMs)
  );
}

/** Testing yesterday's bundle would prove nothing, so a missing or outdated one is rebuilt first. */
function ensureFreshClientBuild(): void {
  const built = path.join(PROJECT_ROOT, "dist/client/index.html");
  const sourceTime = Math.max(
    newestFileTime(path.join(PROJECT_ROOT, "src/client")),
    newestFileTime(path.join(PROJECT_ROOT, "src/shared"))
  );
  if (fs.existsSync(built) && fs.statSync(built).mtimeMs >= sourceTime) return;
  // Vitest sets NODE_ENV=test, which would leave a development build of React in dist
  const { NODE_ENV: _ignored, ...env } = process.env;
  execFileSync(process.execPath, [path.join(PROJECT_ROOT, "node_modules/vite/bin/vite.js"), "build"], {
    cwd: PROJECT_ROOT, env, stdio: "pipe",
  });
}

/**
 * Runs in the page. The app shell hides overflow, so `scrollWidth` alone stays small even when content is
 * cut off. This looks for what a person would notice: anything visible that sticks out of the window,
 * is cut by a surrounding box, or has text running out of its own button.
 */
function findCutOffContent(): string[] {
  const problems = new Set<string>();
  const describe = (el: Element) =>
    `${el.tagName.toLowerCase()}.${(el.getAttribute("class") ?? "").trim().replace(/\s+/g, ".")}`;

  /** Horizontal space in which this element can actually be seen, or null where scrolling sideways is intended. */
  const visibleSpan = (el: Element): [number, number] | null => {
    let left = 0;
    let right = window.innerWidth;
    for (let box = el.parentElement; box; box = box.parentElement) {
      if (box.matches(".code-snippet-box")) return null;
      if (getComputedStyle(box).overflowX === "visible") continue;
      const rect = box.getBoundingClientRect();
      left = Math.max(left, rect.left);
      right = Math.min(right, rect.right);
    }
    return [left, right];
  };

  for (const el of document.querySelectorAll("#root *")) {
    if (el.matches(".sr-only")) continue;
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const span = visibleSpan(el);
    if (span && (rect.left < span[0] - 1 || rect.right > span[1] + 1)) {
      problems.add(`${describe(el)} spans ${rect.left.toFixed(0)}..${rect.right.toFixed(0)}, visible ${span.map((n) => n.toFixed(0)).join("..")}`);
    }
  }

  const walker = document.createTreeWalker(document.querySelector("#root")!, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement!;
    if (!node.textContent?.trim() || parent.closest(".sr-only, option, svg, .code-snippet-box")) continue;
    if (!parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    // Shortened with "…", which is a visible and deliberate cut
    let shortened = false;
    for (let el: Element | null = parent; el && !shortened; el = el.parentElement) {
      shortened = getComputedStyle(el).textOverflow === "ellipsis";
    }
    if (shortened) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const text = range.getBoundingClientRect();
    const box = parent.closest("button, a, .bp-chip, .data-field") ?? parent;
    const boxRect = box.getBoundingClientRect();
    if (text.left < boxRect.left - 1 || text.right > boxRect.right + 1) {
      problems.add(`text "${node.textContent.trim().slice(0, 40)}" runs out of ${describe(box)}`);
    }
  }
  return Array.from(problems);
}

/** Runs in the page. Names of blocks have to be readable in full, at any width. */
function findShortenedNames(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".bp-card-title, .bp-card-sub"))
    .filter((el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 2)
    .map((el) => el.textContent ?? "");
}

/** An app that existed before Sideview was opened: a client, a server with several folders, and a database. */
function existingProject(): Record<string, string> {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "garden-planner", description: "Plans beds, seeds and watering for a small garden" }),
    "src/server/server.ts": `import express from "express";
import { planBeds } from "./planning/bedPlanner";
import { nextWatering } from "./watering/wateringSchedule";
import { listSeeds } from "../database/seeds";
const app = express();
app.get("/api/beds", (_req, res) => res.json(planBeds()));
app.get("/api/watering", (_req, res) => res.json(nextWatering()));
app.get("/api/seeds", (_req, res) => res.json(listSeeds()));
`,
    "src/server/planning/bedPlanner.ts": 'import { listSeeds } from "../../database/seeds";\nexport function planBeds() { return listSeeds(); }\n',
    "src/server/planning/companionPlants.ts": "export function companionPlants() { return []; }\n",
    "src/server/planning/harvestCalendar.ts": "export function harvestCalendar() { return []; }\n",
    "src/server/watering/wateringSchedule.ts": "export function nextWatering() { return 1; }\n",
    "src/server/watering/rainForecast.ts": "export function rainForecast() { return 0; }\n",
    "src/database/seeds.ts": `import { pgTable, text } from "drizzle-orm/pg-core";
export const seeds = pgTable("seeds", { id: text("id").primaryKey(), name: text("name") });
export function listSeeds() { return [seeds]; }
`,
  };
  for (const [name, route] of [["BedOverview", "beds"], ["WateringPlan", "watering"], ["SeedCatalogue", "seeds"]]) {
    files[`src/client/${name}.tsx`] = `export function ${name}() { fetch("/api/${route}"); return <main>${name}</main>; }\n`;
  }
  return files;
}

interface Sideview {
  page: Page;
  demo: DemoSession;
  engine: CompanionEngine;
  server: SideviewHttpServer;
}

describe.skipIf(!executablePath)("Sideview in a real browser", () => {
  let browser: Browser;
  let projectCacheExisted = false;
  const browserErrors: string[] = [];
  const cleanups: Array<() => Promise<unknown>> = [];

  beforeAll(async () => {
    projectCacheExisted = fs.existsSync(PROJECT_CACHE_DIR);
    ensureFreshClientBuild();
    // Without --disable-gpu an installed desktop Chrome can hang on its first page on some Macs
    browser = await chromium.launch({ executablePath: executablePath!, headless: true, args: ["--disable-gpu"] });
  }, 90_000);

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
    expect(browserErrors.splice(0)).toEqual([]);
  });

  afterAll(async () => {
    await browser?.close();
    if (!projectCacheExisted) expect(fs.existsSync(PROJECT_CACHE_DIR)).toBe(false);
  });

  /** A separate demo project, engine, server and tab for every test. */
  async function openSideview(options: { stage: number; width?: number; height?: number }): Promise<Sideview> {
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
    const server = await startSideviewServer({
      engine,
      port: 0,
      onDemoTrigger: (action) => (action === "restart" ? demo.restart() : demo.advance()),
    });
    cleanups.push(() => server.close());

    await demo.startLoop(engine, { autoAdvance: false });
    await expect.poll(() => engine.getState().dataModel.entities.length).toBe(2);
    for (let stage = 1; stage < options.stage; stage++) await demo.advance();

    const page = await openPage(server, { width: options.width ?? 420, height: options.height ?? 820 });
    return { page, demo, engine, server };
  }

  async function openPage(server: SideviewHttpServer, viewport: { width: number; height: number }): Promise<Page> {
    const page = await browser.newPage({ viewport });
    cleanups.push(() => page.close());
    page.on("pageerror", (err) => browserErrors.push(`pageerror: ${err.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") browserErrors.push(`console.error: ${msg.text()} (${msg.location().url})`);
    });
    await page.goto(server.url);
    await page.locator(".sv-tabs").waitFor();
    return page;
  }

  /** Opens an ordinary project the way someone does who starts Sideview on code they already have. */
  async function openExistingProject(width: number, withSession = false) {
    const repo = createRepo("e2e", existingProject());
    cleanups.push(async () => repo.cleanup());
    const engine = new CompanionEngine({
      rootDir: repo.rootDir, port: 0, decisionCooldownMs: 0, enableAgentContext: withSession,
      contextAdapters: [{
        name: "codex",
        read: () => ({ prompt: "Add synthetic flower filters", focusFiles: [], updatedAt: Date.now() }),
      }],
    });
    await engine.start();
    cleanups.push(() => engine.stop());
    const server = await startSideviewServer({ engine, port: 0 });
    cleanups.push(() => server.close());
    const page = await openPage(server, { width, height: 820 });
    await waitForView(page, "blueprint");
    return { page, engine, repo };
  }

  /** Waits until the named view has fully replaced the previous one. */
  async function waitForView(page: Page, mode: ViewMode): Promise<void> {
    await page.waitForFunction((expected) => {
      const views = document.querySelectorAll(".sv-view-wrap");
      return (
        document.querySelector(".app-shell")?.getAttribute("data-mode") === expected &&
        views.length === 1 &&
        getComputedStyle(views[0]).opacity === "1"
      );
    }, mode);
  }

  async function expectNothingCutOff(page: Page, where: string): Promise<void> {
    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(scrollWidth, `page width: ${where}`).toBeLessThanOrEqual(innerWidth + 1);
    // Cards and bars glide into place, so give running animations a moment to finish
    await expect.poll(() => page.evaluate(findCutOffContent), { message: where, timeout: 3000 }).toEqual([]);
  }

  const badge = (page: Page) => page.locator(".sv-badge").getAttribute("title");

  it.each([320, 1280])("follows a writing, planning and registration task across agents at %ipx", async (width) => {
    const demo = createActivityDemo();
    cleanups.push(() => demo.stop());
    const engine = new CompanionEngine({ rootDir: demo.rootDir, port: 0, demoMode: true, decisionCooldownMs: 0 });
    cleanups.push(() => engine.stop());
    await engine.start();
    await demo.startLoop(engine);
    const server = await startSideviewServer({
      engine, port: 0, onDemoTrigger: (action) => action === "restart" ? demo.restart() : demo.advance(),
    });
    cleanups.push(() => server.close());
    const page = await openPage(server, { width, height: 800 });
    const feed = page.getByRole("complementary", { name: "Activity overview" });
    const controls = page.getByRole("region", { name: "Demo controls" });
    const next = controls.getByRole("button", { name: "Next update" });
    const current = feed.locator(".work-current");
    await page.getByText("Simulated demo").waitFor();
    await current.getByText("Updated “Visitor guide”").waitFor();
    expect(await feed.locator(".roster li strong").allTextContents()).toEqual(["Claude Code", "Codex"]);
    await current.getByText(/asks people to reserve a seat/).waitFor();
    expect(await feed.locator(".needs-you").count()).toBe(0);
    await next.click();
    await current.getByText("Updated “Room capacity”").waitFor();
    expect(await feed.locator(".changes strong").allTextContents()).toEqual(["Visitor guide"]);
    await next.click();
    await page.locator(".where-to-look", { hasText: "registration screen" }).waitFor();
    await expectNothingCutOff(page, "Activity overview at " + width);
    await next.click();
    await current.getByText("A check needs attention").waitFor();
    await current.getByText("Needs you").waitFor();
    await next.click();
    await current.getByText("The check finished cleanly").waitFor();
    expect(await current.textContent()).toContain("blocks a 31st booking");
    expect(await current.textContent()).toContain("it passed");
    expect(await feed.getByText("Needs you").count()).toBe(0);
    expect(await page.locator("body").innerText()).not.toMatch(/exec_command|npm test|tool_use|SoundShop/);
    await controls.getByRole("button", { name: "Start again" }).click();
    await current.getByText("Updated “Visitor guide”").waitFor();
    const earlier = feed.getByRole("button", { name: /Earlier activity/ });
    await earlier.click();
    expect(await feed.locator(".work-history li").count()).toBe(2);
    await earlier.click();
    expect(await feed.locator(".work-history").count()).toBe(0);
    expect(engine.getState()).toMatchObject({ agentContextEnabled: false, activityOnly: false, preview: { baseUrl: null } });
  }, TEST_TIMEOUT);

  it("describes tool requests without exposing prompts and removes them in all tabs on opt-out", async () => {
    const repo = createRepo("activity-ui", { "notes.md": "Synthetic example" });
    cleanups.push(async () => repo.cleanup());
    const engine = new CompanionEngine({
      rootDir: repo.rootDir, port: 0, enableAgentContext: true, activityOnly: true,
      contextAdapters: [{ name: "codex", read: () => ({
        prompt: "SYNTHETIC PRIVATE GOAL", focusFiles: [], updatedAt: Date.now(),
        activity: [{ source: "codex", task: "research", result: "requested", timestamp: Date.now() }],
      }) }, { name: "claude-code", read: () => ({
        prompt: null, focusFiles: [], updatedAt: Date.now(),
        activity: [{ source: "claude-code", task: "inspect", result: "requested", timestamp: Date.now() - 3_000 }],
      }) }],
    });
    cleanups.push(() => engine.stop());
    await engine.start();
    const server = await startSideviewServer({ engine, port: 0 });
    cleanups.push(() => server.close());
    const page = await openPage(server, { width: 420, height: 820 });
    const other = await openPage(server, { width: 1280, height: 820 });
    await other.getByRole("heading", { name: "Looking up information" }).waitFor();
    expect(await page.locator(".roster li strong").allTextContents()).toEqual(["Codex", "Claude Code"]);
    expect(await page.locator(".roster li span").allTextContents()).toEqual(["Looking up information", "Looking through files"]);
    expect(await page.locator("body").innerText()).not.toContain("SYNTHETIC PRIVATE GOAL");
    await page.getByRole("button", { name: /Actions only/ }).click();
    await page.getByRole("button", { name: "Turn off sessions and clear replay" }).click();
    await other.getByRole("heading", { name: "Watching for changes" }).waitFor();
    expect(await other.locator("body").innerText()).not.toContain("Looking up information");
    const save = repo.write("library-opening-hours.docx", "synthetic");
    await engine.handleFileBatch([save]);
    await other.getByRole("heading", { name: "Added “Library opening hours”" }).or(
      other.getByRole("heading", { name: "Updated “Library opening hours”" })).waitFor();
    const text = await other.locator("body").innerText();
    expect(text).not.toContain("synthetic");
    expect(text).not.toContain("Waiting for a change");
    expect(text).not.toContain("Claude Code");
    expect(text).not.toContain("Codex");
    expect(await other.locator(".roster").count()).toBe(0);
  }, TEST_TIMEOUT);

  it("starts with a product example and reveals data fields and types on request", async () => {
    const { page } = await openSideview({ stage: 1 });
    await waitForView(page, "data");
    await page.getByText("Studio Pro Headphones").waitFor();
    expect(await page.locator(".demo-source").isVisible()).toBe(false);
    await page.getByRole("button", { name: "See all fields" }).click();
    await page.locator(".data-card-title").first().waitFor();
    expect(await page.locator(".data-card-title").allTextContents()).toEqual(["Category", "Product"]);

    const product = page.locator(".data-card", { has: page.getByText("Product", { exact: true }) }).last();
    expect(await product.locator(".data-field > span:first-child").allTextContents()).toEqual(expect.arrayContaining(["Price Cents", "Category ID", "Category"]));
    expect(await page.locator(".data-field-type").count()).toBe(0);

    const technical = page.getByRole("button", { name: "Technical names" });
    await technical.click();
    expect(await technical.getAttribute("aria-pressed")).toBe("true");
    expect(await product.locator(".data-field").allTextContents()).toContain("priceCentsInt");

    await technical.click();
    expect(await technical.getAttribute("aria-pressed")).toBe("false");
    expect(await page.locator(".data-field-type").count()).toBe(0);
  }, TEST_TIMEOUT);

  it("follows the agent through the whole story with the Next button", async () => {
    const { page } = await openSideview({ stage: 1 });
    await waitForView(page, "data");
    for (const mode of ["blueprint", "blueprint", "preview", "blueprint", "speed"] as const) {
      await page.getByRole("button", { name: "Next demo step" }).click();
      await waitForView(page, mode);
    }
    expect(await badge(page)).toBe("Following live");
  }, TEST_TIMEOUT);

  it("runs a local search, adds suggestions and resets the demo at sidebar and desktop widths", async () => {
    const { page, server, demo, engine } = await openSideview({ stage: 1, width: 320 });
    const outside: string[] = [];
    const trusted = new Set([server.url, demo.previewUrl]);
    await page.route("**/*", (request) => {
      const url = new URL(request.request().url());
      if (trusted.has(url.origin)) return request.continue();
      outside.push(url.origin);
      return request.abort();
    });
    await page.reload();
    await page.getByRole("button", { name: "Show code" }).click();
    await page.getByLabel("Simulated file excerpt").getByText("categoryId", { exact: false }).first().waitFor();
    await page.getByRole("button", { name: "Hide code" }).click();
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const step of ["Check stock", "Connect search", "Try the shop"]) {
      await page.getByRole("button", { name: "Next demo step: " + step }).click();
    }
    const shop = page.frameLocator(".preview-iframe");
    await shop.getByText("3 results").waitFor();
    await shop.getByLabel("Search audio gear").fill("studio");
    await shop.getByText("1 result").waitFor();
    expect(await shop.locator("article .name").allTextContents()).toEqual(["Studio Pro Headphones"]);
    await page.getByRole("button", { name: "Next demo step: Add suggestions" }).click();
    await page.getByText("Suggestions", { exact: true }).first().waitFor();
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await shop.getByLabel("Search audio gear").fill("studio");
    await expect.poll(() => shop.locator("#suggestions option").evaluateAll((nodes) =>
      nodes.map((node) => (node as HTMLOptionElement).value))).toEqual(["Studio Pro Headphones"]);
    await page.getByRole("button", { name: "Next demo step: Compare times" }).click();
    await waitForView(page, "speed");
    await page.getByRole("button", { name: "Start again" }).click();
    await waitForView(page, "data");
    expect(engine.getState().speed.latest).toBeNull();
    expect(outside).toEqual([]);
  }, TEST_TIMEOUT);

  it("explains the change before offering its source in Auto", async () => {
    const { page } = await openSideview({ stage: 3, width: 1280 });
    const requested: string[] = [];
    page.on("request", (req) => { if (req.url().includes("node-snippet")) requested.push(req.url()); });
    await page.getByText("Search results", { exact: true }).click();
    const peek = page.locator(".code-peek");
    await peek.getByText("Return the matching items that are in stock.").waitFor();
    expect(await peek.locator(".code-peek-links").textContent()).toContain("Check stock");
    expect(await page.locator(".sv-stage").innerText()).not.toMatch(/\.ts\b|\/api\/|API|Logic/);
    expect(requested).toEqual([]);
    await peek.getByRole("button", { name: "View code" }).click();
    await peek.locator("code").waitFor();
    expect(await peek.locator("code").textContent()).toContain('/api/search');
    expect(requested).toHaveLength(1);
    await page.getByRole("button", { name: "Close details" }).click();
  }, TEST_TIMEOUT);

  it("draws parallel blocks with connectors that touch their cards, and shows real code on click", async () => {
    const { page } = await openSideview({ stage: 3 });
    await waitForView(page, "blueprint");

    await page.getByRole("button", { name: "Map", exact: true }).click();
    await page.locator(".bp-card", { hasText: "Search API" }).waitFor();
    // Two tables side by side in one row is what makes the drawing two-dimensional
    const dataRow = page.locator(".bp-layer-row.two-col", { has: page.locator('[data-kind="db"]') });
    expect((await dataRow.locator(".bp-card-title").allTextContents()).sort()).toEqual(["Category Data", "Product Data"]);
    // Wait for the transition from the plain map to the full blueprint to settle.
    const positions = () => dataRow.locator(".bp-card").evaluateAll((cards) =>
      cards.map((card) => ({ x: card.getBoundingClientRect().x, y: card.getBoundingClientRect().y })));
    await expect.poll(async () => {
      const row = await positions();
      return Math.abs(row[0].y - row[1].y);
    }).toBeLessThanOrEqual(1);
    const boxes = await positions();
    expect(Math.abs(boxes[0]!.x - boxes[1]!.x)).toBeGreaterThan(100);

    // Longer names get the full width, one below the other, so they can always be read completely
    const logicRows = page.locator(".bp-layer-row.one-col", { has: page.locator('[data-kind="logic"]') });
    expect((await logicRows.locator(".bp-card-title").allTextContents()).sort()).toEqual([
      "Filter In Stock Logic",
      "Rank Products Logic",
    ]);
    const logicBoxes = await Promise.all((await logicRows.locator(".bp-card").all()).map((card) => card.boundingBox()));
    expect(Math.abs(logicBoxes[0]!.x - logicBoxes[1]!.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(logicBoxes[0]!.y - logicBoxes[1]!.y)).toBeGreaterThan(50);
    expect(await page.evaluate(findShortenedNames)).toEqual([]);

    const readConnectors = () =>
      page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll(".bp-card"), (c) => c.getBoundingClientRect());
        const distanceToCard = (x: number, y: number) =>
          Math.min(
            ...cards.map((c) =>
              Math.hypot(Math.max(c.left - x, 0, x - c.right), Math.max(c.top - y, 0, y - c.bottom))
            )
          );
        return Array.from(document.querySelectorAll<SVGPathElement>(".bp-edge > path:first-child"), (line) => {
          const matrix = line.getScreenCTM()!;
          const ends = [0, line.getTotalLength()].map((at) => line.getPointAtLength(at).matrixTransform(matrix));
          return {
            d: line.getAttribute("d") ?? "",
            length: line.getTotalLength(),
            gaps: ends.map((p) => distanceToCard(p.x, p.y)),
          };
        });
      });
    await expect
      .poll(async () => Math.max(...(await readConnectors()).flatMap((c) => c.gaps)), { timeout: 3000 })
      .toBeLessThan(6);
    const connectors = await readConnectors();
    expect(connectors.length).toBeGreaterThanOrEqual(4);
    for (const { d, length } of connectors) {
      expect(d).toMatch(/^M -?[\d.]+ -?[\d.]+ C /);
      expect(d).not.toMatch(/NaN|Infinity|undefined/);
      expect(length).toBeGreaterThan(10);
    }

    await page.locator(".bp-card", { hasText: "Search API" }).click();
    const code = page.locator(".code-peek code");
    await code.waitFor();
    expect(await code.textContent()).toContain('app.get("/api/search"');
    expect(await page.locator(".code-peek-path").textContent()).toContain("src/api/search.ts");
    expect(await page.locator(".code-peek-links").textContent()).toContain("Rank Products Logic");

    await page.keyboard.press("Escape");
    await page.locator(".code-peek").waitFor({ state: "detached" });
  }, TEST_TIMEOUT);

  it("shows the running app at every scale", async () => {
    const { page } = await openSideview({ stage: 4 });
    await waitForView(page, "preview");
    const app = page.frameLocator("iframe.preview-iframe");
    await app.getByText("Studio Pro Headphones").waitFor();
    expect(await page.getByLabel("Preview route").inputValue()).toBe("/search");

    const appWidth = () => app.locator("html").evaluate(() => window.innerWidth);
    const frame = page.locator("iframe.preview-iframe");
    const viewport = (await page.locator(".preview-viewport").boundingBox())!;
    for (const [name, width] of [
      ["Tablet width", 768],
      ["Fit to sidebar", Math.round(viewport.width)],
      ["Desktop width", 1080],
    ] as const) {
      const toggle = page.getByRole("button", { name });
      await toggle.click();
      expect(await toggle.getAttribute("aria-pressed")).toBe("true");
      // The app itself sees a tablet or desktop, while the picture always fills the sidebar
      await expect.poll(appWidth).toBe(width);
      expect(Math.abs((await frame.boundingBox())!.width - viewport.width)).toBeLessThanOrEqual(1);
    }
  }, TEST_TIMEOUT);

  it("captures before and after and compares them with a slider", async () => {
    // The demo app is unstyled until stage 4, so the two pictures really differ
    const { page, demo, server } = await openSideview({ stage: 3 });
    await page.keyboard.press("2");
    await waitForView(page, "preview");

    const capture = async () => {
      const answered = page.waitForResponse((res) => res.url().endsWith("/api/preview/snapshot"));
      await page.getByRole("button", { name: "Compare before and after" }).click();
      const res = await answered;
      expect(res.request().method()).toBe("POST");
      expect(res.headers()["x-sideview-snapshot-error"]).toBeUndefined();
    };
    await capture();
    await page.getByText("Snapshot saved. Compare again after the next change.").waitFor();
    expect(await page.locator(".compare-view").count()).toBe(0);

    await demo.advance();
    await capture();
    await page.locator(".compare-view").waitFor();
    await expect
      .poll(() =>
        page
          .locator(".compare-img")
          .evaluateAll((images) => images.map((img) => [(img as HTMLImageElement).complete, (img as HTMLImageElement).naturalWidth]))
      )
      .toEqual([
        [true, 1024],
        [true, 1024],
      ]);

    const [before, after] = await Promise.all(
      ["before", "after"].map(async (slot) => {
        const res = await fetch(`${server.url}/api/preview/snapshot/${slot}`);
        expect(res.headers.get("content-type")).toBe("image/png");
        return Buffer.from(await res.arrayBuffer());
      })
    );
    expect(before.equals(after)).toBe(false);
    expect(fs.existsSync(path.join(demo.rootDir, ".sideview-cache/snapshots/after.png"))).toBe(true);

    const clip = () => page.locator(".compare-img.after").evaluate((img) => (img as HTMLElement).style.clipPath);
    expect(await clip()).toContain("50%");
    await page.getByLabel("Compare before and after").focus();
    for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowRight");
    expect(await clip()).toContain("40%");

    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 820 });
      await expectNothingCutOff(page, `Compare at ${width}px`);
    }
    await page.getByRole("button", { name: "Back to Live" }).click();
    await page.locator(".compare-view").waitFor({ state: "detached" });
    await page.frameLocator("iframe.preview-iframe").getByText("SoundShop").waitFor();
  }, TEST_TIMEOUT);

  it("shows the measured speed-up with its trend", async () => {
    const { page } = await openSideview({ stage: 6 });
    await waitForView(page, "speed");
    expect(await page.locator(".speed-big").textContent()).toBe("34 ms");
    expect(await page.locator(".speed-delta").textContent()).toBe("↓ 77% lower");

    const trend = page.getByRole("img", { name: /Recent trend over 5 runs, from 148 to 34 ms/ });
    await trend.waitFor();
    const points = (await trend.locator("polyline").getAttribute("points"))!
      .split(" ")
      .map((pair) => pair.split(",").map(Number));
    expect(points).toHaveLength(5);
    expect(points.flat().every(Number.isFinite)).toBe(true);
    // Every run was faster than the one before, so the line only ever goes down (larger y)
    for (let i = 1; i < points.length; i++) expect(points[i][1]).toBeGreaterThan(points[i - 1][1]);
  }, TEST_TIMEOUT);

  it("replays earlier moments and returns to live", async () => {
    const { page, engine } = await openSideview({ stage: 6 });
    await waitForView(page, "speed");
    const liveCaption = await page.locator(".sv-caption").textContent();

    await page.getByRole("button", { name: "Earlier moments", exact: true }).click();
    const earlier = page.locator('.moment-item[data-kind="blueprint"]').last();
    const summary = await earlier.locator(".moment-text").textContent();
    await earlier.click();

    const bar = page.getByRole("region", { name: "Looking back" });
    await bar.getByRole("button", { name: "Back to Live" }).waitFor();
    await waitForView(page, "blueprint");
    await page.locator(".sv-caption", { hasText: summary! }).waitFor();
    expect(await badge(page)).toBe("Looking back");
    // The old view fades out before it is removed
    await page.locator(".speed-container").waitFor({ state: "detached" });

    // Step back to the very first moment, when only the data model existed
    const older = bar.getByRole("button", { name: "Earlier moment" });
    for (let i = 0; i < 15 && (await older.isEnabled()); i++) await older.click();
    await waitForView(page, "data");
    await page.getByText("Each product has a name, price, category and stock status.").waitFor();
    // Looking back is a private matter of this tab: the live view was never switched
    expect(engine.getState().activeMode).toBe("speed");

    await bar.getByRole("button", { name: "Back to Live" }).click();
    await waitForView(page, "speed");
    await bar.waitFor({ state: "detached" });
    await page.locator(".sv-caption", { hasText: liveCaption! }).waitFor();
    expect(await badge(page)).toBe("Following live");
  }, TEST_TIMEOUT);

  it("answers keyboard shortcuts and keeps demo integrations off", async () => {
    const { page, engine } = await openSideview({ stage: 6 });
    await waitForView(page, "speed");

    await page.keyboard.press("p");
    await expect.poll(() => badge(page)).toBe("Pinned");
    expect(engine.getState().control.pinned).toBe(true);
    await page.keyboard.press("a");
    await expect.poll(() => badge(page)).toBe("Following live");

    await page.getByRole("button", { name: "Privacy & settings" }).click();
    await page.getByText(/Session access and external services are disabled/).waitFor();
    expect(await page.getByLabel("API key").count()).toBe(0);
    expect(await page.getByRole("button", { name: "Save translator" }).count()).toBe(0);
  }, TEST_TIMEOUT);

  it("keeps keyboard focus inside settings, returns it, and gives every control a usable size and name", async () => {
    const { page } = await openSideview({ stage: 4, width: 320 });
    await waitForView(page, "preview");
    const opener = page.getByRole("button", { name: "Privacy & settings" });
    await opener.focus();
    await page.keyboard.press("Enter");
    const sheet = page.getByRole("dialog", { name: "Sideview settings" });
    await sheet.waitFor();
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press(i < 5 ? "Tab" : "Shift+Tab");
      expect(await sheet.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    expect(await opener.evaluate((el) => el === document.activeElement)).toBe(true);

    for (const key of ["a", "1", "2", "3"]) {
      await page.keyboard.press(key);
      await page.waitForTimeout(300);
      expect(await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>("#root :is(button, a, select)"))
        .filter((el) => el.checkVisibility())
        .flatMap((el) => {
          const { width, height } = el.getBoundingClientRect();
          const name = el.getAttribute("aria-label");
          const visible = el.innerText.trim().replace(/\s+/g, " ").toLowerCase();
          return [
            ...(width < 24 || height < 24 ? [`${name ?? visible} is ${width}x${height}`] : []),
            ...(name && el.tagName !== "SELECT" && !name.toLowerCase().includes(visible) ? [`${name} hides "${visible}"`] : []),
          ];
        }))).toEqual([]);
    }
  }, TEST_TIMEOUT);

  it("explains opt-in session access and turns it off immediately across tabs", async () => {
    const { page, engine, repo } = await openExistingProject(420, true);
    const second = await browser.newPage({ viewport: { width: 420, height: 820 } });
    cleanups.push(() => second.close());
    await second.goto(page.url());
    await second.getByRole("button", { name: /Sessions on/ }).waitFor();
    await engine.handleFileBatch([repo.write("src/server/search.ts", "export function search() { return []; }")]);
    await second.getByRole("button", { name: "Earlier moments", exact: true }).click();
    await second.locator(".moment-item").first().click();
    await second.getByRole("region", { name: "Looking back" }).waitFor();
    await page.getByRole("button", { name: /Sessions on/ }).click();
    await page.getByRole("button", { name: "Turn off sessions and clear replay" }).click();
    await page.getByText(/No session logs or prompts/).waitFor();
    await second.getByRole("button", { name: /Sessions off/ }).waitFor();
    await second.getByRole("region", { name: "Looking back" }).waitFor({ state: "detached" });
    expect(engine.getState().moments).toEqual([]);
    expect(engine.getState().agentContext.prompt).toBeNull();
    expect(await second.locator(".sv-title-btn").textContent()).not.toContain("Flower Filters");
  }, TEST_TIMEOUT);

  it("offers all five translators in a real project and keeps typing out of shortcuts", async () => {
    const { page, engine } = await openExistingProject(420);
    await page.getByRole("button", { name: /Sessions off/ }).click();
    const sheet = page.getByRole("dialog", { name: "Sideview settings" });
    await sheet.waitFor();
    const tabs = sheet.getByRole("group", { name: "Translator" }).getByRole("button");
    expect(await tabs.allTextContents()).toEqual(["Rules", "Ollama", "OpenAI", "Anthropic", "Gemini"]);
    for (const tab of await tabs.all()) {
      await tab.click();
      expect(await tab.getAttribute("aria-pressed")).toBe("true");
    }
    await sheet.getByRole("button", { name: "Anthropic" }).click();
    expect(await sheet.getByLabel("Model name").inputValue()).toBe("claude-haiku-5-5");

    // Letters typed into a field are text, not shortcuts
    await sheet.getByLabel("API key").fill("");
    await sheet.getByLabel("API key").pressSequentially("pa1,");
    expect(await sheet.getByLabel("API key").inputValue()).toBe("pa1,");
    expect(engine.getState().control).toMatchObject({ pinned: false, autoFollow: true });

    const first = sheet.getByRole("button", { name: "Close settings" });
    const last = sheet.getByRole("button", { name: "Copy T3 Code settings" });
    await first.focus();
    await page.keyboard.press("Shift+Tab");
    expect(await last.evaluate((el) => el === document.activeElement)).toBe(true);
    await page.keyboard.press("Tab");
    expect(await first.evaluate((el) => el === document.activeElement)).toBe(true);
    await sheet.getByLabel("Live app URL").focus();
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    expect(await page.getByRole("button", { name: /Sessions off/ }).evaluate((el) => el === document.activeElement)).toBe(true);
    await page.keyboard.press(",");
    await sheet.waitFor();
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
  }, TEST_TIMEOUT);

  it.each(WIDTHS)("explains an existing project at a glance at %ipx", async (width) => {
    const { page } = await openExistingProject(width);
    expect(await page.locator(".sv-title-btn").textContent()).toBe("Garden Planner");
    expect(await page.locator(".sv-caption").textContent()).toBe("Plans beds, seeds and watering for a small garden");

    const titles = page.locator(".bp-card-title");
    expect(await titles.allTextContents()).toEqual(["Screens", "Behind the scenes", "Planning", "Watering", "Saved information"]);
    expect(await page.locator(".bp-layer-row.two-col").count()).toBe(0);
    expect(await page.locator(".bp-chip").allTextContents()).toEqual(["3 files", "1 file", "3 files", "2 files", "1 file"]);
    await expect.poll(() => page.locator(".bp-edge").count()).toBe(5);
    expect(await page.evaluate(findShortenedNames)).toEqual([]);
    await expectNothingCutOff(page, `Overview at ${width}px`);

    // Every file of an area is one click away, starting with its main file
    await page.locator(".bp-card", { hasText: "Screens" }).click();
    const peek = page.locator(".code-peek");
    await peek.getByRole("button", { name: "View code" }).click();
    await peek.locator("code").waitFor();
    const files = peek.getByRole("list", { name: "Files in Screens" }).getByRole("button");
    expect(await files.count()).toBe(3);
    expect(await files.first().getAttribute("aria-pressed")).toBe("true");
    expect(await peek.locator(".code-peek-path").textContent()).toBe(await files.first().getAttribute("title"));
    const seeds = files.filter({ hasText: "SeedCatalogue.tsx" });
    await seeds.click();
    await expect.poll(() => peek.locator("code").textContent()).toContain("export function SeedCatalogue()");
    expect(await peek.locator(".code-peek-path").textContent()).toBe("src/client/SeedCatalogue.tsx");
    expect(await seeds.getAttribute("aria-pressed")).toBe("true");
    await expectNothingCutOff(page, `Files of an area at ${width}px`);
    await page.keyboard.press("Escape");
    await peek.waitFor({ state: "detached" });

    await page.getByRole("button", { name: "Map", exact: true }).click();
    const scopes = page.getByRole("group", { name: "Map scope" });
    await scopes.getByRole("button", { name: "Recent work" }).click();
    await page.locator(".bp-card-title", { hasText: "Bed Overview Screen" }).waitFor();
    expect(await scopes.getByRole("button", { name: "Recent work" }).getAttribute("aria-pressed")).toBe("true");
    await page.locator(".bp-card-title", { hasText: /^Interface$/ }).waitFor({ state: "detached" });
    await expectNothingCutOff(page, `Recent work at ${width}px`);
    expect(await page.evaluate(findShortenedNames)).toEqual([]);

    await page.getByRole("button", { name: "Overview", exact: true }).click();
    await expect.poll(() => titles.allTextContents()).toEqual(["Screens", "Behind the scenes", "Planning", "Watering", "Saved information"]);
    expect(await badge(page)).toBe("Following live");
  }, TEST_TIMEOUT);

  it("moves from the overview to the edited files as soon as work begins", async () => {
    const { page, repo } = await openExistingProject(420);
    await page.locator(".bp-card-title", { hasText: "Planning" }).waitFor();
    // Only saved to disk: the real file watcher has to notice it
    repo.write(
      "src/server/planning/bedPlanner.ts",
      'import { listSeeds } from "../../database/seeds";\nexport function planBeds() { return listSeeds().slice(0, 4); }\n'
    );
    await page.locator(".bp-card.building", { hasText: "Plan beds" }).waitFor();
    expect(await page.locator(".sv-title-btn").textContent()).toBe("Garden Planner");
    await page.locator(".bp-card-title", { hasText: /^Planning$/ }).waitFor({ state: "detached" });
    // The old caption finishes fading out after the graph has already updated.
    await expect.poll(() => page.locator(".sv-caption").textContent()).toContain("Plan beds");
  }, TEST_TIMEOUT);

  it("suggests a screen to check after a behind-the-scenes change, without requesting code", async () => {
    const { page, repo } = await openExistingProject(320);
    const snippets: string[] = [];
    page.on("request", (req) => { if (req.url().includes("/api/node-snippet")) snippets.push(req.url()); });
    const check = page.getByRole("complementary", { name: "Where to look" });
    expect(await check.count()).toBe(0);
    repo.write("src/server/planning/bedPlanner.ts",
      'import { listSeeds } from "../../database/seeds";\nexport function planBeds() { return listSeeds().slice(0, 3); }\n'
    );
    await check.waitFor({ timeout: 5000 });
    expect(await check.textContent()).toContain("bed overview screen");
    expect(await check.textContent()).toContain("Plan beds");
    await expectNothingCutOff(page, "Where to look at sidebar width");
    expect(snippets).toEqual([]);
  }, TEST_TIMEOUT);

  it.each(WIDTHS)("fits every view and panel at %ipx without cutting anything off", async (width) => {
    const { page } = await openSideview({ stage: 6, width });
    const contentOf: Record<ViewMode, string> = {
      blueprint: ".bp-edge > path",
      preview: "iframe.preview-iframe",
      data: ".data-card",
      speed: ".speed-trend-svg",
    };
    for (const [key, mode] of VIEW_KEYS) {
      await page.keyboard.press(key);
      await waitForView(page, mode);
      await page.locator(contentOf[mode]).first().waitFor({ state: "attached" });
      await expectNothingCutOff(page, `${mode} at ${width}px`);

      if (mode === "blueprint") {
        expect(await page.locator(".bp-card").count()).toBe(6);
        await page.locator(".bp-card", { hasText: "Suggestions API" }).click();
        await page.locator(".code-peek code").waitFor();
        await page.locator(".code-snippet-box").focus();
        expect(await page.locator(".code-snippet-box").evaluate((el) => el === document.activeElement)).toBe(true);
        const restart = page.getByRole("button", { name: "Start again" });
        await expect.poll(() => restart.evaluate((el) => {
          const box = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        })).toBe(true);
        await expectNothingCutOff(page, `Code Peek at ${width}px`);
        await page.keyboard.press("Escape");
      }
      if (mode === "data") {
        await page.getByRole("button", { name: "Technical names" }).click();
        await page.locator(".data-field-type").first().waitFor();
        await expectNothingCutOff(page, `data types at ${width}px`);
      }
    }

    await page.keyboard.press(",");
    const demoSettings = page.getByRole("dialog", { name: "Sideview settings" });
    await demoSettings.waitFor();
    await expectNothingCutOff(page, `Demo settings at ${width}px`);
    await page.keyboard.press("Escape");

    const real = await openExistingProject(width);
    await real.page.keyboard.press(",");
    const sheet = real.page.getByRole("dialog", { name: "Sideview settings" });
    for (const provider of ["Rules", "Ollama", "OpenAI", "Anthropic", "Gemini"]) {
      await sheet.getByRole("button", { name: provider, exact: true }).click();
      await expectNothingCutOff(real.page, `${provider} settings at ${width}px`);
    }
    await real.page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Earlier moments", exact: true }).click();
    await page.locator(".moment-item").first().waitFor();
    await expectNothingCutOff(page, `History at ${width}px`);
    await page.locator(".moment-item").last().click();
    await page.getByRole("region", { name: "Looking back" }).waitFor();
    await expectNothingCutOff(page, `Replay at ${width}px`);
  }, TEST_TIMEOUT);
});
