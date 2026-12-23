import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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
  execFileSync("npm", ["run", "build:client"], { cwd: PROJECT_ROOT, env, stdio: "pipe" });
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
    // The glow is decoration that bleeds over the edges on purpose
    if (el.matches(".ambient-glow, .sr-only") || el.closest("defs")) continue;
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
    const box = parent.closest("button, a, .bp-chip, .sv-badge, .data-field-pill, .data-rel-chip") ?? parent;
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

    demo.startLoop(engine, { autoAdvance: false });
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
    await page.locator(".sv-dock").waitFor();
    return page;
  }

  /** Opens an ordinary project the way someone does who starts Sideview on code they already have. */
  async function openExistingProject(width: number) {
    const repo = createRepo("e2e", existingProject());
    cleanups.push(async () => repo.cleanup());
    const engine = new CompanionEngine({ rootDir: repo.rootDir, port: 0, enableAgentContext: false, decisionCooldownMs: 0 });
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

  it("opens on the data model and switches between plain names and real types", async () => {
    const { page } = await openSideview({ stage: 1 });
    await waitForView(page, "data");
    expect(await page.locator(".data-card-title").allTextContents()).toEqual(["Category", "Product"]);

    const product = page.locator(".data-card", { has: page.getByText("Product", { exact: true }) }).last();
    expect(await product.locator(".data-field-pill").allTextContents()).toContain("Price Cents");
    expect(await page.locator(".data-field-type").count()).toBe(0);

    await page.getByRole("button", { name: "Plain names" }).click();
    await page.getByRole("button", { name: "Showing types" }).waitFor();
    expect(await product.locator(".data-field-pill").allTextContents()).toContain("priceCentsInt");

    await page.getByRole("button", { name: "Showing types" }).click();
    await page.getByRole("button", { name: "Plain names" }).waitFor();
    expect(await page.locator(".data-field-type").count()).toBe(0);
  }, TEST_TIMEOUT);

  it("follows the agent through the whole story with the Next button", async () => {
    const { page } = await openSideview({ stage: 1 });
    await waitForView(page, "data");
    for (const mode of ["blueprint", "blueprint", "preview", "blueprint", "speed"] as const) {
      await page.getByRole("button", { name: "Next demo step" }).click();
      await waitForView(page, mode);
    }
    expect(await badge(page)).toBe("Auto-following");
  }, TEST_TIMEOUT);

  it("draws parallel blocks with connectors that touch their cards, and shows real code on click", async () => {
    const { page } = await openSideview({ stage: 3 });
    await waitForView(page, "blueprint");

    // Two tables side by side in one row is what makes the drawing two-dimensional
    const dataRow = page.locator(".bp-layer-row.two-col", { has: page.locator('[data-kind="db"]') });
    expect((await dataRow.locator(".bp-card-title").allTextContents()).sort()).toEqual(["Category Data", "Product Data"]);
    const boxes = await Promise.all((await dataRow.locator(".bp-card").all()).map((card) => card.boundingBox()));
    expect(Math.abs(boxes[0]!.y - boxes[1]!.y)).toBeLessThanOrEqual(1);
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
    expect(await page.locator(".speed-delta").textContent()).toBe("↓ 77% faster");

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

    await page.getByRole("button", { name: "Recent story milestones" }).click();
    const earlier = page.locator(".moment-item", { has: page.locator(".moment-dot.blueprint") }).last();
    const summary = await earlier.locator(".moment-text").textContent();
    await earlier.click();

    const bar = page.getByRole("region", { name: "Story replay" });
    await bar.getByRole("button", { name: "Back to Live" }).waitFor();
    await waitForView(page, "blueprint");
    await page.locator(".sv-caption", { hasText: summary! }).waitFor();
    expect(await badge(page)).toBe("Replay");
    // The old view fades out before it is removed
    await page.locator(".speed-container").waitFor({ state: "detached" });

    // Step back to the very first moment, when only the data model existed
    const older = bar.getByRole("button", { name: "Earlier moment" });
    for (let i = 0; i < 15 && (await older.isEnabled()); i++) await older.click();
    await waitForView(page, "data");
    await page.getByText("Shaping Category & Product data structure").waitFor();
    // Looking back is a private matter of this tab: the live view was never switched
    expect(engine.getState().activeMode).toBe("speed");

    await bar.getByRole("button", { name: "Back to Live" }).click();
    await waitForView(page, "speed");
    await bar.waitFor({ state: "detached" });
    await page.locator(".sv-caption", { hasText: liveCaption! }).waitFor();
    expect(await badge(page)).toBe("Auto-following");
  }, TEST_TIMEOUT);

  it("answers keyboard shortcuts and offers all five translators", async () => {
    const { page, engine } = await openSideview({ stage: 6 });
    await waitForView(page, "speed");

    await page.keyboard.press("p");
    await expect.poll(() => badge(page)).toBe("Pinned");
    expect(engine.getState().control.pinned).toBe(true);
    await page.keyboard.press("a");
    await expect.poll(() => badge(page)).toBe("Auto-following");

    await page.getByRole("button", { name: "Translator & sidebar settings" }).click();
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

    await sheet.getByRole("button", { name: "Anthropic" }).focus();
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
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
    expect(await titles.allTextContents()).toEqual(["Interface", "Server", "Planning", "Watering", "Database"]);
    expect(await page.locator(".bp-layer-row.two-col").count()).toBe(0);
    expect(await page.locator(".bp-chip").allTextContents()).toEqual(["3 files", "1 file", "3 files", "2 files", "1 file"]);
    await expect.poll(() => page.locator(".bp-edge").count()).toBe(5);
    expect(await page.evaluate(findShortenedNames)).toEqual([]);
    await expectNothingCutOff(page, `Overview at ${width}px`);

    // Every file of an area is one click away, starting with its main file
    await page.locator(".bp-card", { hasText: "Interface" }).click();
    const peek = page.locator(".code-peek");
    await peek.locator("code").waitFor();
    const files = peek.getByRole("list", { name: "Files in Interface" }).getByRole("button");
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

    const scopes = page.getByRole("group", { name: "Blueprint scope" });
    await scopes.getByRole("button", { name: "Active files" }).click();
    await page.locator(".bp-card-title", { hasText: "Bed Overview Screen" }).waitFor();
    expect(await scopes.getByRole("button", { name: "Active files" }).getAttribute("aria-pressed")).toBe("true");
    await page.locator(".bp-card-title", { hasText: /^Interface$/ }).waitFor({ state: "detached" });
    await expectNothingCutOff(page, `Active files at ${width}px`);
    expect(await page.evaluate(findShortenedNames)).toEqual([]);

    await page.getByRole("button", { name: "Auto", exact: true }).click();
    await expect.poll(() => titles.allTextContents()).toEqual(["Interface", "Server", "Planning", "Watering", "Database"]);
    expect(await badge(page)).toBe("Auto-following");
  }, TEST_TIMEOUT);

  it("moves from the overview to the edited files as soon as work begins", async () => {
    const { page, repo } = await openExistingProject(420);
    await page.locator(".bp-card-title", { hasText: "Planning" }).waitFor();
    // Only saved to disk: the real file watcher has to notice it
    repo.write(
      "src/server/planning/bedPlanner.ts",
      'import { listSeeds } from "../../database/seeds";\nexport function planBeds() { return listSeeds().slice(0, 4); }\n'
    );
    await page.locator(".bp-card.building", { hasText: "Plan Beds Logic" }).waitFor();
    expect(
      await page.getByRole("group", { name: "Blueprint scope" }).getByRole("button", { name: "Active files" }).getAttribute("aria-pressed")
    ).toBe("true");
    expect(await page.locator(".sv-caption").textContent()).toContain("Plan Beds Logic");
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
        await expectNothingCutOff(page, `Code Peek at ${width}px`);
        await page.keyboard.press("Escape");
      }
      if (mode === "data") {
        await page.getByRole("button", { name: "Plain names" }).click();
        await page.locator(".data-field-type").first().waitFor();
        await expectNothingCutOff(page, `data types at ${width}px`);
      }
    }

    await page.keyboard.press(",");
    const sheet = page.getByRole("dialog", { name: "Sideview settings" });
    for (const provider of ["Rules", "Ollama", "OpenAI", "Anthropic", "Gemini"]) {
      await sheet.getByRole("button", { name: provider, exact: true }).click();
      await expectNothingCutOff(page, `${provider} settings at ${width}px`);
    }
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Recent story milestones" }).click();
    await page.locator(".moment-item").first().waitFor();
    await expectNothingCutOff(page, `History at ${width}px`);
    await page.locator(".moment-item").last().click();
    await page.getByRole("region", { name: "Story replay" }).waitFor();
    await expectNothingCutOff(page, `Replay at ${width}px`);
  }, TEST_TIMEOUT);
});
