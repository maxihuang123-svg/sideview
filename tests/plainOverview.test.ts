import { describe, expect, it } from "vitest";
import { activityText, plainMap, screenToCheck } from "../src/client/utils/plainOverview.js";
import type { BlueprintNode, BlueprintState } from "../src/shared/types.js";

function part(id: string, label: string, overrides: Partial<BlueprintNode> = {}): BlueprintNode {
  return {
    id, kind: "logic", label, subtitle: "Code in src/shop.ts", filePath: "src/shop.ts",
    technicalName: "shopImplementation", status: "building", chipLabel: "New", evidence: "detected",
    lastChangedAt: 1, changeCount: 1, linkCount: 1, diffStatus: "unchanged", ...overrides,
  };
}

function fixture(): BlueprintState {
  return {
    nodes: [
      part("old", "Check Stock Logic", { filePath: "src/services/inventoryCheck.ts" }),
      part("save", "Save Cart API", { kind: "api", diffStatus: "updated" }),
    ],
    edges: [{ id: "request", from: "save", to: "old", active: true, evidence: "detected" }],
    totalRepoNodes: 2, hasSyntaxError: false,
  };
}

function describeChange(blueprint: BlueprintState) {
  return activityText({
    blueprint, mode: "blueprint", caption: "Technical fallback",
    dataModel: { available: false, entities: [], lastUpdatedAt: 0 },
  });
}

describe("non-technical overview", () => {
  it("keeps the detected connections but reserves the change marker for the actual edit", () => {
    const source = fixture();
    const overview = plainMap(source, false);
    expect(overview.edges).toEqual(source.edges);
    expect(overview.nodes.map(({ label, chipLabel }) => [label, chipLabel]))
      .toEqual([["Check stock", ""], ["Save cart", "Changed"]]);
    expect(overview.nodes.map((node) => node.subtitle).join(" ")).not.toMatch(/\.ts|src\/|Logic|API/);
    expect(source.nodes[1].label).toBe("Save Cart API");
    expect(describeChange(source)).toBe("“Save cart” changed. It uses “Check stock”.");
  });

  it("distinguishes a possible connection from a detected one, including incoming links", () => {
    const source = fixture();
    source.edges[0].evidence = "inferred";
    expect(describeChange(source)).toContain("may connect");
    source.edges[0].evidence = "observed";
    source.nodes[0].diffStatus = "updated";
    source.nodes[1].diffStatus = "unchanged";
    expect(describeChange(source)).toBe("“Check stock” changed. It’s used by “Save cart”.");
    source.edges = [];
    expect(describeChange(source)).toBe("“Check stock” changed.");
  });

  it("traces an edit back to a screen and prefers evidence to a guessed shortcut", () => {
    const source = fixture();
    source.nodes.push(part("checkout", "Checkout Screen", { kind: "ui" }));
    source.nodes[0].diffStatus = "updated";
    source.nodes[1].diffStatus = "unchanged";
    source.edges.push(
      { id: "guess", from: "checkout", to: "old", active: true, evidence: "inferred" },
      { id: "call", from: "checkout", to: "save", active: true, evidence: "observed" }
    );
    expect(screenToCheck(plainMap(source, false))).toEqual({
      screen: "Checkout screen", possible: false, reason: "It relies on “Check stock” through “Save cart”.",
    });
    source.edges.pop();
    expect(screenToCheck(plainMap(source, false))).toMatchObject({
      possible: true, reason: "It may rely on “Check stock”.",
    });
  });

  it("avoids guessing a screen with a cycle, an unrelated edit or an unfinished save", () => {
    const source = fixture();
    source.edges.push({ id: "loop", from: "old", to: "save", active: true, evidence: "detected" });
    source.nodes.push(part("checkout", "Checkout Screen", { kind: "ui" }));
    expect(screenToCheck(source)).toBeNull();
    source.edges.push({ id: "ui", from: "checkout", to: "save", active: true, evidence: "detected" });
    expect(screenToCheck({ ...source, hasSyntaxError: true })).toBeNull();
    source.nodes[1].diffStatus = "unchanged";
    expect(screenToCheck(source)).toBeNull();
  });

  it("uses the project's own labels when a path happens to match a demo fixture", () => {
    const source = fixture();
    source.nodes[0].label = "Reserve Seats Logic";
    expect(plainMap(source, false).nodes[0].label).toBe("Reserve seats");
    expect(plainMap(source, true).nodes[0].label).toBe("Check stock");
    source.nodes[0].status = "updating";
    expect(describeChange(source)).toContain("still being edited");
  });
});
