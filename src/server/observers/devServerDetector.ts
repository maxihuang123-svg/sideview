import fs from "node:fs";
import path from "node:path";
import { projectPath } from "../projectPaths.js";
import { serviceUrl } from "../serviceUrl.js";
import type { PreviewState } from "../../shared/types.js";
import type { RepoGraphSnapshot } from "../analyzer/index.js";

const COMMON_DEV_PORTS = [5173, 3000, 3001, 4321, 5174, 8080, 4000, 8000];

export interface EmbedProbeResult {
  reachable: boolean;
  embeddable: boolean;
  authBlocked: boolean;
  blockReason: string | null;
  statusCode: number | null;
}

// Matches a whole path word, so "/auth/callback" and "/login.html" count but "/authors" does not
const AUTH_PATH_PATTERN = /\/(?:login|signin|sign-in|sso|auth|authorize|authenticate)(?![a-z])/i;

/**
 * Checks whether a local URL is reachable, whether it sits behind a sign-in wall, and whether
 * HTTP security headers (X-Frame-Options or CSP frame-ancestors) will block embedding inside an iframe.
 * Never strips or bypasses security headers — reports honestly instead.
 */
export async function probePreviewUrl(url: string, timeoutMs = 1200): Promise<EmbedProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = new URL(url);
    let res: Response;
    for (let hop = 0; ; hop++) {
      res = await fetch(current.href, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
      });
      void res.body?.cancel().catch(() => {});
      const location = res.headers.get("location");
      if (res.status < 300 || res.status >= 400 || !location) break;

      const redirect = new URL(location, current);
      const signIn = redirect.pathname.match(AUTH_PATH_PATTERN);
      const outside = redirect.origin !== current.origin || redirect.username || redirect.password;
      if (signIn || outside || hop >= 4) {
        return {
          reachable: true,
          embeddable: false,
          authBlocked: Boolean(signIn),
          blockReason: signIn ? `Route redirects to a login screen (${signIn[0]})`
            : outside ? "The app redirects to a different origin" : "Too many redirects",
          statusCode: res.status,
        };
      }
      current = redirect;
    }

    if (res.status === 401 || res.status === 403) {
      return {
        reachable: true,
        embeddable: false,
        authBlocked: true,
        blockReason: `Route requires sign-in (HTTP ${res.status})`,
        statusCode: res.status,
      };
    }

    const xfo = (res.headers.get("x-frame-options") ?? "").trim().toUpperCase();
    const csp = (res.headers.get("content-security-policy") ?? "").trim().toLowerCase();

    if (xfo === "DENY") {
      return {
        reachable: true,
        embeddable: false,
        authBlocked: false,
        blockReason: "Blocked by app security header (X-Frame-Options: DENY)",
        statusCode: res.status,
      };
    }
    if (xfo === "SAMEORIGIN") {
      return {
        reachable: true,
        embeddable: false,
        authBlocked: false,
        blockReason: "App restricts embedding to its own port (X-Frame-Options: SAMEORIGIN)",
        statusCode: res.status,
      };
    }

    const frameAncestorsMatch = csp.match(/frame-ancestors\s+([^;]+)/);
    if (frameAncestorsMatch) {
      const directive = frameAncestorsMatch[1].trim();
      if (
        directive.includes("'none'") ||
        (directive.includes("'self'") && !directive.includes("localhost") && !directive.includes("127.0.0.1") && !directive.includes("*"))
      ) {
        return {
          reachable: true,
          embeddable: false,
          authBlocked: false,
          blockReason: `Blocked by Content-Security-Policy (frame-ancestors ${directive})`,
          statusCode: res.status,
        };
      }
    }

    return {
      reachable: true,
      embeddable: true,
      authBlocked: false,
      blockReason: null,
      statusCode: res.status,
    };
  } catch {
    return {
      reachable: false,
      embeddable: false,
      authBlocked: false,
      blockReason: "Dev server not responding",
      statusCode: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

function guessPreferredPortsFromPackageJson(rootDir: string): number[] {
  const pkgPath = projectPath(rootDir, "package.json");
  if (!pkgPath) return COMMON_DEV_PORTS;
  try {
    const raw = fs.readFileSync(pkgPath, "utf8");
    const pkg = JSON.parse(raw) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const preferred: number[] = [];

    // Explicit --port flags in dev script
    const devScript = pkg.scripts?.dev ?? pkg.scripts?.start ?? "";
    const portMatch = devScript.match(/(?:--port|-p|PORT=)\s*=?\s*(\d{4,5})/);
    if (portMatch) preferred.push(Number(portMatch[1]));

    if (deps.vite) preferred.push(5173, 5174);
    if (deps.next) preferred.push(3000, 3001);
    if (deps.astro) preferred.push(4321);
    if (deps["react-scripts"]) preferred.push(3000);

    return Array.from(new Set([...preferred, ...COMMON_DEV_PORTS]));
  } catch {
    return COMMON_DEV_PORTS;
  }
}

const UI_FILE_PATTERN = /\.(?:tsx|jsx|css|scss|sass|html|vue|svelte)$/i;
const MAX_ROUTE_SEARCH_DEPTH = 6;

/**
 * Walks "who uses this?" edges outward from the edited nodes and returns the route of the closest page.
 * When several pages are equally close, the one already on screen wins so the preview never hops around.
 */
function findNearestPageRoute(
  snapshot: RepoGraphSnapshot,
  parentsOf: Map<string, string[]>,
  startIds: string[],
  maxDepth: number,
  previousRoute: string
): string | null {
  const visited = new Set(startIds);
  let frontier = startIds;
  for (let depth = 0; depth <= maxDepth && frontier.length > 0; depth++) {
    const routes: string[] = [];
    for (const id of frontier) {
      const node = snapshot.nodes.get(id);
      if (node?.kind === "ui" && node.routePath) routes.push(node.routePath);
    }
    if (routes.length > 0) {
      return routes.includes(previousRoute) ? previousRoute : routes[0];
    }

    const next: string[] = [];
    for (const id of frontier) {
      for (const parentId of parentsOf.get(id) ?? []) {
        if (visited.has(parentId)) continue;
        visited.add(parentId);
        next.push(parentId);
      }
    }
    frontier = next;
  }
  return null;
}

export function inferActiveRouteFromSnapshot(
  snapshot: RepoGraphSnapshot,
  previousRoute: string
): string {
  const recentFiles = snapshot.recentChangedFiles.slice(0, 6);
  if (recentFiles.length > 0) {
    const parentsOf = new Map<string, string[]>();
    for (const edge of snapshot.edges) {
      const list = parentsOf.get(edge.to);
      if (list) list.push(edge.from);
      else parentsOf.set(edge.to, [edge.from]);
    }

    for (const recent of recentFiles) {
      const changed = Array.from(snapshot.nodes.values()).filter((n) => n.filePath === recent.filePath);
      if (changed.length === 0) continue;
      const isUiFile =
        UI_FILE_PATTERN.test(recent.filePath) || changed.some((n) => n.kind === "ui" || n.kind === "style");
      // Backend edits only follow a page that calls them directly; a deep walk would jump to unrelated screens
      const route = findNearestPageRoute(
        snapshot,
        parentsOf,
        changed.map((n) => n.id),
        isUiFile ? MAX_ROUTE_SEARCH_DEPTH : 1,
        previousRoute
      );
      if (route) return route;
    }
  }

  if (previousRoute && (snapshot.discoveredRoutes.length === 0 || snapshot.discoveredRoutes.includes(previousRoute))) {
    return previousRoute;
  }
  return snapshot.discoveredRoutes[0] ?? "/";
}

export class DevServerObserver {
  private readonly rootDir: string;
  private selfPort: number;
  private manualBaseUrl: string | null;
  private autoDetect: boolean;
  private revision = 0;
  private manualRoute: string | null = null;
  private lastProbeAt = 0;
  private cachedState: PreviewState = {
    available: false,
    baseUrl: null,
    activeRoute: "/",
    fullUrl: null,
    embeddable: false,
    embedBlockReason: null,
    authBlocked: false,
    detectedSource: "none",
    buildStatus: "ok",
    routes: [],
    lastUpdatedFile: null,
    lastUpdatedAt: 0,
  };

  constructor(options: { rootDir: string; selfPort: number; manualPreviewUrl?: string | null; autoDetect?: boolean }) {
    this.rootDir = path.resolve(options.rootDir);
    this.selfPort = options.selfPort;
    this.manualBaseUrl = options.manualPreviewUrl ? serviceUrl(options.manualPreviewUrl) : null;
    this.autoDetect = !this.manualBaseUrl && options.autoDetect === true;
  }

  /** Sideview may land on another port than requested; it must never mistake itself for the user's app. */
  setSelfPort(port: number): void {
    this.selfPort = port;
  }

  setManualPreviewUrl(url: string | null): void {
    this.manualBaseUrl = url ? serviceUrl(url) : null;
    this.autoDetect = false;
    this.revision++;
    this.lastProbeAt = 0;
  }

  setManualRoute(route: string): void {
    this.manualRoute = route.startsWith("/") ? route : "/" + route;
  }

  getState(): PreviewState {
    return this.cachedState;
  }

  async refresh(snapshot: RepoGraphSnapshot, forceProbe = false): Promise<PreviewState> {
    const now = Date.now();
    const activeRoute = this.manualRoute ?? inferActiveRouteFromSnapshot(snapshot, this.cachedState.activeRoute);
    const routes = snapshot.discoveredRoutes.length > 0 ? snapshot.discoveredRoutes : ["/"];
    const recentUiFile =
      snapshot.recentChangedFiles.find((r) => {
        const lower = r.filePath.toLowerCase();
        return lower.endsWith(".tsx") || lower.endsWith(".jsx") || lower.endsWith(".css") || lower.endsWith(".html");
      })?.filePath ?? this.cachedState.lastUpdatedFile;
    const hasUiSyntaxError = Array.from(snapshot.parseErrorFiles).some((f) => {
      const lower = f.toLowerCase();
      return lower.endsWith(".tsx") || lower.endsWith(".jsx") || lower.endsWith(".css") || lower.endsWith(".html");
    });

    if (!this.manualBaseUrl && !this.autoDetect) {
      this.cachedState = {
        available: false, baseUrl: null, activeRoute, fullUrl: null, routes,
        embeddable: false, embedBlockReason: null, authBlocked: false, detectedSource: "none",
        buildStatus: hasUiSyntaxError ? "updating" : "ok", lastUpdatedFile: recentUiFile, lastUpdatedAt: 0,
      };
      return this.cachedState;
    }
    const revision = this.revision;

    // Avoid excessive probing (throttle to every 5s unless forced)
    if (!forceProbe && now - this.lastProbeAt < 5000) {
      const fullUrl = this.cachedState.baseUrl ? `${this.cachedState.baseUrl}${activeRoute}` : null;
      this.cachedState = {
        ...this.cachedState,
        activeRoute,
        fullUrl,
        routes,
        lastUpdatedFile: recentUiFile,
        buildStatus: hasUiSyntaxError ? "updating" : "ok",
      };
      return this.cachedState;
    }

    this.lastProbeAt = now;

    if (this.manualBaseUrl) {
      const targetUrl = `${this.manualBaseUrl}${activeRoute}`;
      const probe = await probePreviewUrl(targetUrl);
      if (revision !== this.revision) return this.cachedState;
      this.cachedState = {
        available: probe.reachable,
        baseUrl: this.manualBaseUrl,
        activeRoute,
        fullUrl: probe.reachable ? targetUrl : null,
        embeddable: probe.embeddable,
        embedBlockReason: probe.blockReason,
        authBlocked: probe.authBlocked,
        detectedSource: "manual",
        buildStatus: hasUiSyntaxError ? "updating" : probe.reachable ? "ok" : "error",
        routes,
        lastUpdatedFile: recentUiFile,
        lastUpdatedAt: now,
      };
      return this.cachedState;
    }

    // Auto-detect a running local dev server
    const ports = guessPreferredPortsFromPackageJson(this.rootDir).filter((p) => p !== this.selfPort);
    for (const port of ports) {
      const candidateBase = `http://127.0.0.1:${port}`;
      const probe = await probePreviewUrl(candidateBase, 350);
      if (revision !== this.revision) return this.cachedState;
      if (probe.reachable) {
        const targetUrl = `${candidateBase}${activeRoute}`;
        const routeProbe = activeRoute === "/" ? probe : await probePreviewUrl(targetUrl, 450);
        if (revision !== this.revision) return this.cachedState;
        this.cachedState = {
          autoDetect: true,
          available: true,
          baseUrl: candidateBase,
          activeRoute,
          fullUrl: targetUrl,
          embeddable: routeProbe.embeddable,
          embedBlockReason: routeProbe.blockReason,
          authBlocked: routeProbe.authBlocked,
          detectedSource: "auto",
          buildStatus: hasUiSyntaxError ? "updating" : "ok",
          routes,
          lastUpdatedFile: recentUiFile,
          lastUpdatedAt: now,
        };
        return this.cachedState;
      }
    }

    this.cachedState = {
      available: false,
      baseUrl: null,
      activeRoute,
      fullUrl: null,
      embeddable: false,
      autoDetect: true,
      embedBlockReason: "No local dev server detected yet",
      authBlocked: false,
      detectedSource: "none",
      buildStatus: hasUiSyntaxError ? "updating" : "ok",
      routes,
      lastUpdatedFile: recentUiFile,
      lastUpdatedAt: now,
    };
    return this.cachedState;
  }
}
