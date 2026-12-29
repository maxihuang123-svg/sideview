import type { BlueprintNode, BlueprintState, DataModelState, ViewMode, VisualState } from "../../shared/types";

export const scenes = [
  {
    title: "Find headphones in stock",
    body: "You’ve asked an agent to add search to SoundShop. It starts by organizing the products so shoppers can find what they need.",
    progress: "Organize the catalog",
    next: "Check stock",
    caption: "Each product has a name, price, category and stock status.",
  },
  {
    title: "Skip sold-out items",
    body: "The agent adds two checks. Does the name match the search? Can someone buy the item today?",
    progress: "Check what’s in stock",
    next: "Connect search",
    caption: "Both checks use the same product list.",
  },
  {
    title: "Connect the search",
    body: "The agent connects both checks so a shopper can ask “Which headphones can I buy?” and see only available matches.",
    progress: "Connect the two checks",
    next: "Try the shop",
    caption: "Choose a part to see how it works and what it connects to.",
  },
  {
    title: "Try it yourself",
    body: "The search box is ready to try. Replace “headphones” with “studio” in the shop to narrow three matches to one.",
    progress: "Try a search",
    next: "Add suggestions",
    caption: "This sample shop responds to what you type.",
  },
  {
    title: "Suggest as you type",
    body: "The agent adds suggestions so shoppers can spot what they want before they finish typing.",
    progress: "Suggest products as you type",
    next: "Compare times",
    caption: "Suggestions and results share the same name check.",
  },
  {
    title: "How long is the wait?",
    body: "In this simulation, shoppers wait 114 milliseconds less for results. Sideview uses your own measurements when you work on a real project.",
    progress: "Compare the wait time",
    next: "Start again",
    caption: "Five simulated runs show how search time changed.",
  },
];

// These names apply only to the sample project. The analyzer supplies the blocks,
// their connections and the evidence of changes in both the demo and real projects.
const shop: Record<string, [string, string]> = {
  "src/services/searchRanker.ts": ["Match names", "Find products that match what a shopper typed."],
  "src/services/inventoryCheck.ts": ["Check stock", "Leave out products that have sold out."],
  "src/api/search.ts": ["Search results", "Return the matching items that are in stock."],
  "src/api/suggestions.ts": ["Suggestions", "Offer up to three matching product names."],
  "src/pages/Search.tsx": ["Search box", "Shoppers type what they’re looking for here."],
  "src/styles/search.css": ["Appearance", "The shape and spacing of the search box."],
};

const areas: Record<string, string> = {
  Interface: "Screens",
  Database: "Saved information",
  Server: "Behind the scenes",
  Components: "Parts of the screen",
  Styling: "Appearance",
  Backend: "Behind the scenes",
  API: "App requests",
  "API Handlers": "Handling requests",
  "API Routes": "Where requests go",
  Routes: "Paths through the app",
  "API & Services": "Requests and services",
  "App State": "Current activity",
  "App Logic": "How the app works",
  "Shared Code": "Shared tools",
  "Data Models": "Types of information",
  "Screens & Components": "Screens and controls",
  "Domain Rules": "How the app works",
  Middleware: "Request checks",
  Hooks: "Screen behavior",
  Types: "Types of information",
};

const roles = {
  ui: "What people see and interact with",
  style: "How the app looks",
  api: "Handles requests from other parts of the app",
  logic: "How the app handles this task",
  db: "Information the app keeps",
  external: "A service the app connects to",
};

function topic(label: string): string {
  const name = label.replace(/ (?:API|Logic|Data|Styling)$/, "");
  return name.replace(/\b[A-Z][a-z]+\b/g, (word, index) => index ? word.toLowerCase() : word);
}

function describe(node: BlueprintNode, demo: boolean): [string, string] {
  if (demo) {
    if (node.filePath === "prisma/schema.prisma") {
      return node.label.startsWith("Category")
        ? ["Categories", "The groups that products belong to."]
        : ["Product list", "The shop’s prices, names and stock levels."];
    }
    if (shop[node.filePath]) return shop[node.filePath];
  }
  if (node.memberCount) {
    return [Object.hasOwn(areas, node.label) ? areas[node.label] : node.label, node.subtitle];
  }
  return [topic(node.label), roles[node.kind]];
}

// Only the disposable Open Day simulation has this known context.
const openDay: Record<string, [string, string]> = {
  "src/pages/Registration.tsx": ["Registration screen", "A visitor asks to reserve a seat."],
  "src/server/places.ts": ["Booking request", "The app looks up the number of guests and seats."],
  "src/server/checkAvailability.ts": ["Check availability", "The booking rule decides whether to accept another guest."],
};

/** Preserve the actual graph. Give the same parts everyday names in Overview. */
export function plainMap(source: BlueprintState, demo: boolean, activityDemo = false): BlueprintState {
  return {
    ...source,
    nodes: source.nodes.map((node) => {
      const sample = activityDemo && Object.hasOwn(openDay, node.filePath) ? openDay[node.filePath] : undefined;
      const [label, role] = sample ?? describe(node, demo);
      let subtitle = role;
      if (!demo && !sample && !node.memberCount) {
        const usedBy = source.edges.find((edge) => edge.to === node.id && edge.evidence !== "inferred");
        const parent = usedBy && source.nodes.find((part) => part.id === usedBy.from);
        if (parent) {
          const caller = describe(parent, false)[0];
          if (node.kind === "api") subtitle = "Handles requests from “" + caller + "”";
          if (node.kind === "logic") subtitle = "Used by “" + caller + "”";
          if (node.kind === "db") subtitle = "Stores information used by “" + caller + "”";
          if (node.kind === "style") subtitle = "Controls how “" + caller + "” looks";
        }
      }
      // Several recently touched nodes can stay active. Highlight only the last actual edit.
      const status = node.status === "building" && node.diffStatus === "unchanged"
        ? node.linkCount ? "connected" : "ready" : node.status;
      const chipLabel = status === "building" ? node.diffStatus === "added" ? "Added" : "Changed"
        : status === "updating" ? "Editing" : status === "reading" ? "In focus" : "";
      return { ...node, label, subtitle, chipLabel, status };
    }),
  };
}

type Activity = {
  mode: ViewMode;
  caption: string;
  blueprint: BlueprintState;
  dataModel: DataModelState;
  demoIndex?: number;
};

function recentChanges(blueprint: BlueprintState): BlueprintNode[] {
  return blueprint.nodes.filter((node) =>
    node.status === "building" && (node.diffStatus === "added" || node.diffStatus === "updated")
  ).sort((a, b) => b.lastChangedAt - a.lastChangedAt);
}

export interface ScreenCheck {
  screen: string;
  possible: boolean;
  reason: string;
}

/** Work backwards from the last edit to a visible part of the app.
 * A longer, detected path is more useful than a guessed shortcut. Only
 * suggest a check, never claim that a save made it to the running app.
 */
export function screenToCheck(blueprint: BlueprintState): ScreenCheck | null {
  const change = recentChanges(blueprint)[0];
  if (!change || change.kind === "ui" || change.memberCount || blueprint.hasSyntaxError) return null;
  const nodes = new Map(blueprint.nodes.map((node) => [node.id, node]));
  for (const possible of [false, true]) {
    const seen = new Set([change.id]);
    const queue = [[change]];
    for (const path of queue) {
      const current = path[0];
      if (current.kind === "ui") {
        const via = path.slice(1, -1).map((part) => part.label);
        const through = via.length ? " through “" + via[0] + "”" : "";
        const verb = possible ? " may rely on " : " relies on ";
        return {
          screen: current.label,
          possible,
          reason: "It" + verb + "“" + change.label + "”" + through + ".",
        };
      }
      for (const edge of blueprint.edges) {
        if (edge.to !== current.id || seen.has(edge.from) || (!possible && edge.evidence === "inferred")) continue;
        const parent = nodes.get(edge.from);
        if (!parent || parent.memberCount) continue;
        seen.add(parent.id);
        queue.push([parent, ...path]);
      }
    }
  }
  return null;
}

/** Say what changed and only claim a relationship when an edge is present. */
export function activityText({ mode, caption, blueprint, dataModel, demoIndex }: Activity): string {
  if (demoIndex && scenes[demoIndex - 1]) return scenes[demoIndex - 1].caption;
  if (mode === "speed" || mode === "preview") return caption;
  if (mode === "data") {
    const changed = dataModel.entities.filter((e) => e.recentlyChanged).map((e) => e.friendlyName);
    return changed.length ? "Changes to the information stored for " + changed.slice(0, 2).join(" and ") + "."
      : "What this app remembers and how those records fit together.";
  }
  const editing = blueprint.nodes.find((node) => node.status === "updating");
  if (editing) return "“" + describe(editing, false)[0] + "” is still being edited. The last readable version is shown.";
  const changes = recentChanges(blueprint);
  const latest = changes[0];
  if (!latest) {
    if (blueprint.nodes.some((node) => node.status === "building")) return "Showing the parts connected to recent work.";
    if (blueprint.nodes.length === 0) return "Waiting for a change in this project.";
    return caption;
  }
  const name = describe(latest, false)[0];
  const edge = blueprint.edges.find((e) => e.from === latest.id) ?? blueprint.edges.find((e) => e.to === latest.id);
  const related = edge && blueprint.nodes.find((n) => n.id === (edge.from === latest.id ? edge.to : edge.from));
  const lead = "“" + name + (latest.diffStatus === "added" ? "” was added." : "” changed.");
  if (!edge || !related) {
    return changes.length > 1 ? lead + " Other changes include “" + describe(changes[1], false)[0] + "”." : lead;
  }
  const part = "“" + describe(related, false)[0] + "”";
  if (edge.evidence === "inferred") return lead + " It may connect to " + part + ".";
  return lead + (edge.from === latest.id ? " It uses " + part + "." : " It’s used by " + part + ".");
}

export function plainState(state: VisualState, step = state.demoStep?.index): VisualState {
  const isOpenDay = Boolean(state.activityDemo);
  const caption = state.translator.mode === "rules" ? activityText({
    ...state, mode: state.activeMode, demoIndex: step,
  }) : state.caption;
  return {
    ...state,
    caption: isOpenDay && state.activeMode === "blueprint"
      ? "Follow a booking from the registration screen to the seat check." : caption,
    blueprint: state.translator.mode === "rules" ? plainMap(state.blueprint, Boolean(state.demoStep), isOpenDay) : state.blueprint,
    moments: state.moments.map((moment) => moment.snapshot && state.translator.mode === "rules"
      ? { ...moment, summary: activityText(moment.snapshot) } : moment),
  };
}
