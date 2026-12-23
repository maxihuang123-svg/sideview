import { afterEach, describe, expect, it } from "vitest";
import { RepoAnalyzer, type RepoGraphSnapshot } from "../src/server/analyzer/index.js";
import { selectActiveFeatureSlice } from "../src/server/analyzer/slicer.js";
import { inferActiveRouteFromSnapshot } from "../src/server/observers/devServerDetector.js";
import {
  createDeepRouteRepo,
  createGoRepo,
  createMonorepo,
  createNextAppRepo,
  createPythonRepo,
  createRepo,
  createRustRepo,
  createTrpcGraphqlRepo,
  type FixtureRepo,
} from "./fixtures/builders.js";

const repos: FixtureRepo[] = [];

function use(repo: FixtureRepo): FixtureRepo {
  repos.push(repo);
  return repo;
}

function index(repo: FixtureRepo): RepoGraphSnapshot {
  return new RepoAnalyzer(repo.rootDir).indexAll();
}

function edgeIds(snapshot: RepoGraphSnapshot): string[] {
  return snapshot.edges.map((e) => e.id);
}

function entity(snapshot: RepoGraphSnapshot, id: string) {
  const found = snapshot.entities.find((e) => e.id === id);
  if (!found) throw new Error(`No data model ${id}. Known: ${snapshot.entities.map((e) => e.id).join(", ")}`);
  return found;
}

afterEach(() => {
  for (const repo of repos.splice(0)) repo.cleanup();
});

describe("Next.js App Router", () => {
  it("classifies screens, server actions, route handlers and middleware by their directives", () => {
    const snapshot = index(use(createNextAppRepo()));

    expect(snapshot.nodes.get("ui:app/page.tsx")).toMatchObject({ kind: "ui", routePath: "/" });
    expect(snapshot.nodes.get("ui:app/search/page.tsx")).toMatchObject({ kind: "ui", routePath: "/search" });
    expect(snapshot.nodes.get("ui:app/search/page.tsx")?.hints).toContain("client-component");
    expect(snapshot.nodes.get("api:app/actions.ts")?.hints).toContain("server-action");
    expect(snapshot.nodes.get("api:GET:/api/search")).toMatchObject({
      kind: "api",
      filePath: "app/api/search/route.ts",
    });
    expect(snapshot.nodes.get("api:MW:middleware.ts")).toMatchObject({ kind: "api", technicalName: "Middleware" });
    expect(snapshot.parseErrorFiles.size).toBe(0);
  });

  it("keeps a page with an inline server action a screen, with its route group left out of the address", () => {
    const snapshot = index(use(createNextAppRepo()));
    expect(snapshot.nodes.get("ui:app/(shop)/cart/page.tsx")).toMatchObject({ kind: "ui", routePath: "/cart" });
    expect(snapshot.discoveredRoutes).toEqual(["/", "/cart", "/search"]);
  });

  it("links screen -> route handler / server action -> logic -> database across files", () => {
    const edges = edgeIds(index(use(createNextAppRepo())));
    expect(edges).toEqual(
      expect.arrayContaining([
        "ui:app/search/page.tsx->api:GET:/api/search",
        "ui:app/search/page.tsx->api:app/actions.ts",
        "ui:app/search/page.tsx->ui:components/ProductCard.tsx",
        "ui:app/page.tsx->api:app/actions.ts",
        "api:GET:/api/search->logic:lib/ranking.ts",
        "api:GET:/api/search->db:lib/prisma.ts",
        "api:GET:/api/search->db:product",
        "api:app/actions.ts->db:product",
      ])
    );
  });

  it("reads Prisma models with fields and relations", () => {
    const snapshot = index(use(createNextAppRepo()));
    const product = entity(snapshot, "db:product");
    expect(product.fields.map((f) => f.name)).toEqual([
      "id",
      "title",
      "priceCents",
      "inStock",
      "category",
      "categoryId",
    ]);
    expect(product.fields.find((f) => f.name === "id")?.isKey).toBe(true);
    expect(product.relations).toEqual([{ field: "category", target: "Category", targetId: "db:category" }]);
    expect(entity(snapshot, "db:category").relations).toEqual([
      { field: "products", target: "Product", targetId: "db:product" },
    ]);
  });
});

describe("Monorepo workspaces", () => {
  it("resolves the same @/ alias to each app's own source folder", () => {
    const edges = edgeIds(index(use(createMonorepo())));
    expect(edges).toContain("ui:apps/web/src/pages/Search.tsx->logic:apps/web/src/lib/config.ts");
    expect(edges).toContain("api:GET:/api/search->logic:apps/api/src/lib/config.ts");
    expect(edges).not.toContain("ui:apps/web/src/pages/Search.tsx->logic:apps/api/src/lib/config.ts");
    expect(edges).not.toContain("api:GET:/api/search->logic:apps/web/src/lib/config.ts");
  });

  it("links workspace packages, including ones published from an unbuilt dist folder and subpaths", () => {
    const edges = edgeIds(index(use(createMonorepo())));
    expect(edges).toContain("api:GET:/api/search->db:packages/db/src/index.ts");
    expect(edges).toContain("api:GET:/api/search->logic:packages/search/src/index.ts");
    expect(edges).toContain("ui:apps/web/src/pages/Search.tsx->logic:packages/search/src/highlight.ts");
    // The frontend talks to the backend of a sibling workspace
    expect(edges).toContain("ui:apps/web/src/pages/Search.tsx->api:GET:/api/search");
    expect(edges).toContain("api:GET:/api/search->db:document");
  });

  it("follows re-exports through a barrel file", () => {
    const edges = edgeIds(index(use(createMonorepo())));
    expect(edges).toContain("logic:packages/search/src/index.ts->logic:packages/search/src/rank.ts");
    expect(edges).toContain("logic:packages/search/src/index.ts->logic:packages/search/src/highlight.ts");
  });

  it("picks up a workspace package the agent adds while Sideview is running", () => {
    const repo = use(createMonorepo());
    const analyzer = new RepoAnalyzer(repo.rootDir);
    analyzer.indexAll();

    const importing = repo.write(
      "apps/api/src/notify.ts",
      `import { sendEmail } from "@acme/email";\nexport const notify = () => sendEmail("hi");\n`
    );
    // Listed importer-first on purpose: watchers do not promise any useful order
    const snapshot = analyzer.applyBatch([
      importing,
      repo.write("packages/email/src/index.ts", `export const sendEmail = (body: string) => body.length;\n`),
      repo.write("packages/email/package.json", JSON.stringify({ name: "@acme/email", main: "src/index.ts" })),
    ]);
    expect(edgeIds(snapshot)).toContain("logic:apps/api/src/notify.ts->logic:packages/email/src/index.ts");
  });

  it("applies an edited per-app tsconfig right away", () => {
    const repo = use(createMonorepo());
    const analyzer = new RepoAnalyzer(repo.rootDir);
    analyzer.indexAll();
    const snapshot = analyzer.applyBatch([
      repo.write(
        "apps/web/tsconfig.json",
        JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["./source/*"] } } })
      ),
      repo.write("apps/web/source/lib/config.ts", `export const apiBase = "/v2";\n`),
    ]);
    expect(edgeIds(snapshot)).toContain(
      "ui:apps/web/src/pages/Search.tsx->logic:apps/web/source/lib/config.ts"
    );
  });

  it("reads the Prisma schema that lives inside a package", () => {
    const document = entity(index(use(createMonorepo())), "db:document");
    expect(document.filePath).toBe("packages/db/prisma/schema.prisma");
    expect(document.relations.map((r) => r.targetId)).toEqual(["db:author"]);
  });
});

describe("tRPC and GraphQL", () => {
  it("finds tRPC procedures without mistaking the namespace around them for one", () => {
    const snapshot = index(use(createTrpcGraphqlRepo()));
    const procedures = Array.from(snapshot.nodes.keys()).filter((id) => id.startsWith("api:TRPC:"));
    expect(procedures.sort()).toEqual(["api:TRPC:create", "api:TRPC:health", "api:TRPC:list"]);
  });

  it("links the page to the procedures it calls, and procedures to logic and data", () => {
    const edges = edgeIds(index(use(createTrpcGraphqlRepo())));
    expect(edges).toEqual(
      expect.arrayContaining([
        "ui:src/pages/Items.tsx->api:TRPC:list",
        "ui:src/pages/Items.tsx->api:TRPC:create",
        "api:TRPC:create->logic:src/services/reorder.ts",
        // `ctx.db.item.findMany()` is how tRPC apps reach the database
        "api:TRPC:list->db:item",
      ])
    );
    expect(edges).not.toContain("ui:src/pages/Items.tsx->api:TRPC:health");
  });

  it("merges GraphQL operations from the schema with their resolvers", () => {
    const snapshot = index(use(createTrpcGraphqlRepo()));
    const operations = Array.from(snapshot.nodes.keys()).filter((id) => id.startsWith("api:GQL:"));
    expect(operations.sort()).toEqual(["api:GQL:createItem", "api:GQL:items", "api:GQL:supplier"]);
    // The resolver is the interesting place to look at, not the schema line
    expect(snapshot.nodes.get("api:GQL:items")?.filePath).toBe("src/graphql/resolvers.ts");

    const edges = edgeIds(snapshot);
    expect(edges).toContain("api:GQL:items->db:item");
    expect(edges).toContain("api:GQL:supplier->db:supplier");
  });

  it("reads GraphQL types as data models but not Query or Mutation", () => {
    const snapshot = index(use(createTrpcGraphqlRepo()));
    expect(snapshot.entities.map((e) => e.id).sort()).toEqual(["db:item", "db:supplier"]);
    const item = entity(snapshot, "db:item");
    expect(item.fields.map((f) => [f.name, f.type])).toEqual([
      ["id", "ID"],
      ["name", "String"],
      ["quantity", "Int"],
      ["supplier", "Supplier"],
    ]);
    expect(item.relations).toEqual([{ field: "supplier", target: "Supplier", targetId: "db:supplier" }]);
    expect(entity(snapshot, "db:supplier").relations.map((r) => r.targetId)).toEqual(["db:item"]);
  });
});

describe("Python", () => {
  it("finds FastAPI, Flask and Django routes", () => {
    const snapshot = index(use(createPythonRepo()));
    expect(snapshot.nodes.get("api:GET:/api/search")?.filePath).toBe("app/main.py");
    expect(snapshot.nodes.get("api:POST:/admin/reindex")?.filePath).toBe("flask_admin/views.py");
    expect(snapshot.nodes.get("api:GET:/reports/")?.filePath).toBe("django_site/urls.py");
  });

  it("follows absolute, multi-line and relative imports between local modules", () => {
    const edges = edgeIds(index(use(createPythonRepo())));
    expect(edges).toEqual(
      expect.arrayContaining([
        "api:GET:/api/search->logic:app/services/search.py", // from app.services import search
        "logic:app/services/search.py->db:items", // from app.models import (...)
        "logic:app/services/search.py->logic:app/services/ranking.py", // from .ranking import score
        "api:POST:/admin/reindex->logic:app/services/search.py",
        "api:GET:/reports/->logic:django_site/views.py", // from . import views
      ])
    );
  });

  it("reads SQLAlchemy columns with nested arguments and foreign keys", () => {
    const snapshot = index(use(createPythonRepo()));
    const items = entity(snapshot, "db:items");
    expect(items.fields.map((f) => [f.name, f.type])).toEqual([
      ["id", "integer"],
      ["title", "string"],
      ["in_stock", "boolean"],
      ["category_id", "integer"],
    ]);
    expect(items.fields[0].isKey).toBe(true);
    expect(items.relations).toEqual([{ field: "category_id", target: "categories", targetId: "db:categories" }]);
  });

  it("does not present base classes or request schemas as database tables", () => {
    const snapshot = index(use(createPythonRepo()));
    expect(snapshot.entities.map((e) => e.id).sort()).toEqual(["db:categories", "db:items"]);
  });
});

describe("Go", () => {
  it("finds Gin and Chi routes and follows go.mod imports between packages", () => {
    const snapshot = index(use(createGoRepo()));
    expect(snapshot.nodes.get("api:API:/api/search")?.filePath).toBe("cmd/api/main.go");
    expect(snapshot.nodes.get("api:API:/admin/stats")?.filePath).toBe("internal/admin/routes.go");

    const edges = edgeIds(snapshot);
    expect(edges).toEqual(
      expect.arrayContaining([
        "api:API:/api/search->api:internal/handlers/products.go",
        "api:internal/handlers/products.go->db:internal/store/products.go",
        "api:API:/admin/stats->db:internal/store/products.go", // aliased import
        "db:internal/store/products.go->db:product",
      ])
    );
  });

  it("ignores imports from another module that only shares a name prefix", () => {
    const edges = edgeIds(index(use(createGoRepo())));
    expect(edges.filter((id) => id.startsWith("logic:internal/billing/client.go->"))).toEqual([]);
  });

  it("reads a GORM struct as a data model", () => {
    const product = entity(index(use(createGoRepo())), "db:product");
    expect(product.fields.map((f) => [f.name, f.type])).toEqual([
      ["ID", "uint"],
      ["Title", "string"],
      ["PriceCents", "int64"],
      ["CreatedAt", "time.Time"],
    ]);
    expect(product.fields.filter((f) => f.isKey).map((f) => f.name)).toEqual(["ID"]);
  });
});

describe("Rust", () => {
  it("finds Axum routes and follows mod and crate:: imports", () => {
    const snapshot = index(use(createRustRepo()));
    expect(snapshot.nodes.get("api:API:/api/search")?.filePath).toBe("src/main.rs");
    expect(edgeIds(snapshot)).toEqual(
      expect.arrayContaining([
        "api:API:/api/search->api:src/handlers/mod.rs", // mod handlers;
        "api:API:/api/search->db:src/store.rs", // mod store; + use crate::store::ProductStore
        "api:src/handlers/mod.rs->api:src/handlers/search.rs", // pub mod search;
        "api:src/handlers/search.rs->db:src/store.rs", // use crate::store::{...}
      ])
    );
  });
});

describe("Active feature slice", () => {
  const cases: Array<{ name: string; create: () => FixtureRepo; edited: string; expected: string[] }> = [
    {
      name: "Next.js",
      create: createNextAppRepo,
      edited: "app/api/search/route.ts",
      expected: ["ui:app/search/page.tsx", "api:GET:/api/search", "logic:lib/ranking.ts", "db:product"],
    },
    {
      name: "monorepo",
      create: createMonorepo,
      edited: "apps/api/src/server.ts",
      expected: ["ui:apps/web/src/pages/Search.tsx", "api:GET:/api/search", "db:document"],
    },
    {
      name: "tRPC + GraphQL",
      create: createTrpcGraphqlRepo,
      edited: "src/pages/Items.tsx",
      expected: ["ui:src/pages/Items.tsx", "db:item"],
    },
    {
      name: "Python",
      create: createPythonRepo,
      edited: "app/services/search.py",
      expected: ["api:GET:/api/search", "logic:app/services/search.py", "db:items"],
    },
    {
      name: "Go",
      create: createGoRepo,
      edited: "internal/handlers/products.go",
      expected: ["api:internal/handlers/products.go", "db:internal/store/products.go"],
    },
    {
      name: "Rust",
      create: createRustRepo,
      edited: "src/handlers/search.rs",
      expected: ["api:src/handlers/search.rs", "db:src/store.rs"],
    },
  ];

  it.each(cases)("stays within 6 connected pieces around the edited $name file", ({ create, edited, expected }) => {
    const repo = use(create());
    const analyzer = new RepoAnalyzer(repo.rootDir);
    analyzer.indexAll();
    const now = Date.now();
    const snapshot = analyzer.applyBatch([
      { relativePath: edited, absolutePath: `${repo.rootDir}/${edited}`, kind: "update", timestamp: now },
    ]);

    const slice = selectActiveFeatureSlice(snapshot, { maxNodes: 6, now });
    const ids = slice.nodes.map((n) => n.id);
    expect(snapshot.nodes.size).toBeGreaterThan(3);
    expect(ids.length).toBeLessThanOrEqual(6);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(expected));
    expect(slice.nodes.some((n) => n.filePath === edited && slice.activeNodeIds.has(n.id))).toBe(true);
    for (const edge of slice.edges) {
      expect(ids).toContain(edge.from);
      expect(ids).toContain(edge.to);
    }
  });
});

describe("Moving from file to file", () => {
  it("always shows the file that was just saved, even after many others were edited once", () => {
    const files: Record<string, string> = {
      "src/lib/log.ts": "export const log = (m: string) => m;\n",
    };
    const names = ["orders", "carts", "users", "coupons", "refunds", "reviews", "reports", "tickets"];
    // Earlier files have more links, so ranking by connections alone would keep showing those
    names.forEach((name, i) => {
      const imports = names.slice(i + 1).map((other) => `import "./${other}";`).join("\n");
      files[`src/services/${name}.ts`] = `${imports}\nexport const ${name} = 1;\n`;
    });
    const repo = use(createRepo("focus", files));
    const analyzer = new RepoAnalyzer(repo.rootDir);
    analyzer.indexAll();

    const start = Date.now() - 60_000;
    names.forEach((name, i) => {
      const file = `src/services/${name}.ts`;
      const now = start + i * 1000;
      const snapshot = analyzer.applyBatch([
        { ...repo.write(file, `${files[file]}export const revision = ${i};\n`), timestamp: now },
      ]);
      const slice = selectActiveFeatureSlice(snapshot, { maxNodes: 6, now });
      expect(slice.nodes.map((n) => n.filePath)).toContain(file);
    });
  });
});

describe("Following the screen being edited", () => {
  function editIn(repo: FixtureRepo, relativePath: string, content: string): RepoGraphSnapshot {
    const analyzer = new RepoAnalyzer(repo.rootDir);
    analyzer.indexAll();
    return analyzer.applyBatch([repo.write(relativePath, content)]);
  }

  it("traces a component three levels below its page back to the page's route", () => {
    const snapshot = editIn(
      use(createDeepRouteRepo()),
      "src/components/Leaf.tsx",
      `export function Leaf() {\n  return <strong>Total due</strong>;\n}\n`
    );
    expect(snapshot.discoveredRoutes).toEqual(["/", "/account", "/checkout"]);
    expect(inferActiveRouteFromSnapshot(snapshot, "/")).toBe("/checkout");
  });

  it("traces through a barrel file and a lazily loaded screen part", () => {
    const repo = use(
      createRepo("barrel-route", {
        "src/components/index.ts": `export { Leaf } from "./Leaf";\n`,
        "src/components/Leaf.tsx": `export const Leaf = () => <i>1</i>;\n`,
        "src/components/Panel.tsx": `import { Leaf } from "./index";\nexport default function Panel() { return <Leaf />; }\n`,
        "src/pages/Home.tsx": `export const Home = () => <p>Home</p>;\n`,
        "src/pages/Settings.tsx": `import { lazy } from "react";\nconst Panel = lazy(() => import("../components/Panel"));\nexport function Settings() { return <Panel />; }\n`,
      })
    );
    const snapshot = editIn(repo, "src/components/Leaf.tsx", `export const Leaf = () => <i>2</i>;\n`);
    expect(inferActiveRouteFromSnapshot(snapshot, "/")).toBe("/settings");
  });

  it("stays on the current page when a shared component is equally close to several", () => {
    const snapshot = editIn(
      use(createDeepRouteRepo()),
      "src/components/Banner.tsx",
      `export function Banner() {\n  return <p>Free returns</p>;\n}\n`
    );
    expect(inferActiveRouteFromSnapshot(snapshot, "/account")).toBe("/account");
    expect(inferActiveRouteFromSnapshot(snapshot, "/")).toBe("/");
  });

  it("does not jump screens for a backend edit far away from any page", () => {
    const repo = use(createNextAppRepo());
    const snapshot = editIn(repo, "lib/ranking.ts", `export const rankByTitle = <T,>(items: T[]) => items;\n`);
    expect(inferActiveRouteFromSnapshot(snapshot, "/cart")).toBe("/cart");
  });
});
