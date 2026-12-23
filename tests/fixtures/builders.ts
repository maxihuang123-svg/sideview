import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FileChangeEvent, FileChangeKind } from "../../src/server/watcher.js";

/** A throwaway project on disk. The test that creates it calls `cleanup()`. */
export interface FixtureRepo {
  rootDir: string;
  /** Writes a file and returns the event a file watcher would report for it. */
  write(relativePath: string, content: string, kind?: FileChangeKind): FileChangeEvent;
  cleanup(): void;
}

const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

export function createRepo(name: string, files: Record<string, string> = {}): FixtureRepo {
  // Real path, because macOS temp folders are symlinks and watchers report the resolved location
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `sideview-${name}-`)));
  const write: FixtureRepo["write"] = (relativePath, content, kind = "update") => {
    const absolutePath = path.join(rootDir, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, content, "utf8");
    return { relativePath, absolutePath, kind, timestamp: Date.now() };
  };
  for (const [relativePath, content] of Object.entries(files)) write(relativePath, content);
  return {
    rootDir,
    write,
    cleanup: () => fs.rmSync(rootDir, { recursive: true, force: true }),
  };
}

/** Next.js App Router with a client component, server actions, a route handler, middleware and Prisma. */
export function createNextAppRepo(): FixtureRepo {
  return createRepo("next", {
    "package.json": json({
      name: "shop-web",
      private: true,
      scripts: { dev: "next dev" },
      dependencies: { next: "^15.3.0", react: "^19.1.0", "@prisma/client": "^6.8.0" },
    }),
    "tsconfig.json": json({ compilerOptions: { strict: true, paths: { "@/*": ["./*"] } } }),
    "prisma/schema.prisma": `generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

model Category {
  id       String    @id @default(cuid())
  name     String    @unique
  products Product[]
}

model Product {
  id         String   @id @default(cuid())
  title      String
  priceCents Int
  inStock    Boolean  @default(true)
  category   Category @relation(fields: [categoryId], references: [id])
  categoryId String

  @@index([title])
}
`,
    "lib/prisma.ts": `import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };
export const prisma = globalForPrisma.prisma ?? new PrismaClient();
`,
    "lib/ranking.ts": `export function rankByTitle(items: Array<{ title: string }>, query: string) {
  return [...items].sort((a, b) => a.title.indexOf(query) - b.title.indexOf(query));
}
`,
    "app/layout.tsx": `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
    "app/page.tsx": `import Link from "next/link";
import { subscribe } from "@/app/actions";

export default function HomePage() {
  return (
    <main>
      <Link href="/search">Search the shop</Link>
      <form action={subscribe}><input name="email" /></form>
    </main>
  );
}
`,
    "app/search/page.tsx": `"use client";

import { useState } from "react";
import { ProductCard } from "@/components/ProductCard";
import { saveSearch } from "../actions";

export default function SearchPage() {
  const [items, setItems] = useState<Array<{ id: string; title: string }>>([]);
  async function search(q: string) {
    const res = await fetch(\`/api/search?q=\${encodeURIComponent(q)}\`);
    setItems(await res.json());
    await saveSearch(q);
  }
  return (
    <main>
      <input onChange={(e) => void search(e.target.value)} />
      {items.map((item) => <ProductCard key={item.id} title={item.title} />)}
    </main>
  );
}
`,
    // A Server Component with an inline action: the directive belongs to the function, not to the file
    "app/(shop)/cart/page.tsx": `import { prisma } from "@/lib/prisma";

export default async function CartPage() {
  async function clearCart() {
    "use server";
    await prisma.product.updateMany({ data: { inStock: true } });
  }
  return <form action={clearCart}><button>Clear cart</button></form>;
}
`,
    "components/ProductCard.tsx": `export function ProductCard({ title }: { title: string }) {
  return <article>{title}</article>;
}
`,
    "app/actions.ts": `"use server";

import { prisma } from "@/lib/prisma";

export async function saveSearch(query: string) {
  await prisma.product.count({ where: { title: { contains: query } } });
}

export async function subscribe(form: FormData) {
  return String(form.get("email"));
}
`,
    "app/api/search/route.ts": `import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { rankByTitle } from "@/lib/ranking";

export async function GET(request: Request) {
  const q = new URL(request.url).searchParams.get("q") ?? "";
  const items = await prisma.product.findMany({ where: { title: { contains: q } } });
  return NextResponse.json(rankByTitle(items, q));
}
`,
    "middleware.ts": `import { NextResponse, type NextRequest } from "next/server";

export function middleware(request: NextRequest) {
  if (!request.cookies.has("session")) {
    return NextResponse.redirect(new URL("/login", request.url));
  }
  return NextResponse.next();
}

export const config = { matcher: ["/account/:path*"] };
`,
  });
}

/** npm workspaces with two apps that both define \`@/\`, and two shared packages (one published from dist). */
export function createMonorepo(): FixtureRepo {
  const appTsconfig = json({
    extends: "../../tsconfig.base.json",
    compilerOptions: { baseUrl: ".", paths: { "@/*": ["./src/*"] } },
    include: ["src"],
  });
  return createRepo("monorepo", {
    "package.json": json({ name: "acme", private: true, workspaces: ["apps/*", "packages/*"] }),
    "tsconfig.base.json": json({ compilerOptions: { strict: true, module: "ESNext" } }),

    "apps/web/package.json": json({
      name: "@acme/web",
      private: true,
      dependencies: { react: "^19.1.0", "@acme/search": "*" },
    }),
    "apps/web/tsconfig.json": appTsconfig,
    "apps/web/src/lib/config.ts": `export const apiBase = "/api";\n`,
    "apps/web/src/pages/Search.tsx": `import { apiBase } from "@/lib/config";
import { highlight } from "@acme/search/highlight";

export function SearchPage() {
  const run = () => fetch("/api/search?q=desk");
  return <button data-base={apiBase} onClick={run}>{highlight("Search", "Sea")}</button>;
}
`,

    "apps/api/package.json": json({
      name: "@acme/api",
      private: true,
      main: "src/server.ts",
      dependencies: { express: "^5.1.0", "@acme/db": "*", "@acme/search": "*" },
    }),
    "apps/api/tsconfig.json": appTsconfig,
    "apps/api/src/lib/config.ts": `export const port = Number(process.env.PORT ?? 4000);\n`,
    "apps/api/src/server.ts": `import express from "express";
import { port } from "@/lib/config";
import { prisma } from "@acme/db";
import { rank } from "@acme/search";

const app = express();
app.get("/api/search", async (req, res) => {
  const rows = await prisma.document.findMany();
  res.json(rank(rows, String(req.query.q ?? "")));
});
app.listen(port);
`,

    "packages/db/package.json": json({
      name: "@acme/db",
      main: "./src/index.ts",
      dependencies: { "@prisma/client": "^6.8.0" },
    }),
    "packages/db/tsconfig.json": json({ extends: "../../tsconfig.base.json" }),
    "packages/db/src/index.ts": `import { PrismaClient } from "@prisma/client";

export const prisma = new PrismaClient();
`,
    "packages/db/prisma/schema.prisma": `model Author {
  id        String     @id
  name      String
  documents Document[]
}

model Document {
  id       String @id
  title    String
  body     String
  author   Author @relation(fields: [authorId], references: [id])
  authorId String
}
`,

    // Published from a build folder that Sideview deliberately does not index
    "packages/search/package.json": json({
      name: "@acme/search",
      type: "module",
      exports: {
        ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
        "./*": { types: "./dist/*.d.ts", import: "./dist/*.js" },
      },
    }),
    "packages/search/tsconfig.json": json({ extends: "../../tsconfig.base.json" }),
    "packages/search/src/index.ts": `export { rank } from "./rank.js";
export * from "./highlight.js";
`,
    "packages/search/src/rank.ts": `export function rank<T extends { title: string }>(rows: T[], query: string): T[] {
  return rows.filter((row) => row.title.includes(query));
}
`,
    "packages/search/src/highlight.ts": `export function highlight(text: string, term: string): string {
  return text.replace(term, \`<mark>\${term}</mark>\`);
}
`,
  });
}

/** One backend that offers the same data over tRPC (nested routers, \`ctx.db\`) and GraphQL. */
export function createTrpcGraphqlRepo(): FixtureRepo {
  return createRepo("trpc-graphql", {
    "package.json": json({
      name: "inventory",
      private: true,
      dependencies: { "@trpc/server": "^11.1.0", "@trpc/react-query": "^11.1.0", graphql: "^16.11.0" },
    }),
    "schema.graphql": `"""An item in the warehouse"""
type Item {
  id: ID!
  name: String!
  quantity: Int!
  supplier: Supplier
}

type Supplier {
  id: ID!
  name: String!
  items: [Item!]!
}

type Query {
  items(search: String): [Item!]!
  supplier(id: ID!): Supplier
}

type Mutation {
  createItem(name: String!): Item!
}
`,
    "src/server/trpc.ts": `import { initTRPC } from "@trpc/server";
import { z } from "zod";
import { reorderLevel } from "../services/reorder";

const t = initTRPC.context<{ db: any }>().create();
export const router = t.router;
export const publicProcedure = t.procedure;

export const appRouter = router({
  items: router({
    list: publicProcedure.query(({ ctx }) => ctx.db.item.findMany()),
    create: publicProcedure
      .input(z.object({ name: z.string() }))
      .mutation(({ ctx, input }) => ctx.db.item.create({ data: { ...input, quantity: reorderLevel } })),
  }),
  health: publicProcedure.query(() => "ok"),
});

export type AppRouter = typeof appRouter;
`,
    "src/services/reorder.ts": `export const reorderLevel = 10;\n`,
    "src/lib/trpc.ts": `import { createTRPCReact } from "@trpc/react-query";
import type { AppRouter } from "../server/trpc";

export const trpc = createTRPCReact<AppRouter>();
`,
    "src/pages/Items.tsx": `import { trpc } from "../lib/trpc";

export function ItemsPage() {
  const items = trpc.items.list.useQuery();
  const create = trpc.items.create.useMutation();
  return (
    <section>
      <button onClick={() => create.mutate({ name: "Desk" })}>Add</button>
      {items.data?.map((item: { id: string; name: string }) => <p key={item.id}>{item.name}</p>)}
    </section>
  );
}
`,
    "src/graphql/resolvers.ts": `import { reorderLevel } from "../services/reorder";

export const resolvers = {
  Query: {
    items: (_parent: unknown, _args: unknown, ctx: any) => ctx.prisma.item.findMany(),
    supplier: (_parent: unknown, args: { id: string }, ctx: any) =>
      ctx.prisma.supplier.findUnique({ where: { id: args.id } }),
  },
  Mutation: {
    createItem: (_parent: unknown, args: { name: string }, ctx: any) =>
      ctx.prisma.item.create({ data: { ...args, quantity: reorderLevel } }),
  },
};
`,
  });
}

/** FastAPI app with SQLAlchemy models, plus Flask and Django entry points as found in older services. */
export function createPythonRepo(): FixtureRepo {
  return createRepo("python", {
    "requirements.txt": "fastapi\nsqlalchemy\nflask\ndjango\n",
    "app/__init__.py": "",
    "app/database.py": `from sqlalchemy import create_engine
from sqlalchemy.orm import DeclarativeBase, sessionmaker

engine = create_engine("sqlite:///shop.db")
SessionLocal = sessionmaker(bind=engine)


class Base(DeclarativeBase):
    pass
`,
    "app/models.py": `from sqlalchemy import Boolean, Column, ForeignKey, Integer, String
from sqlalchemy.orm import relationship

from app.database import Base


class Category(Base):
    __tablename__ = "categories"

    id = Column(Integer, primary_key=True)
    name = Column(String(80), nullable=False, unique=True)
    items = relationship("Item", back_populates="category")


class Item(Base):
    __tablename__ = "items"

    id = Column(Integer, primary_key=True)
    title = Column(String(255), nullable=False)
    in_stock = Column(Boolean, default=True)
    category_id = Column(Integer, ForeignKey("categories.id"), nullable=False)
    category = relationship("Category", back_populates="items")
`,
    "app/schemas.py": `from pydantic import BaseModel


class ItemOut(BaseModel):
    id: int
    title: str
`,
    "app/services/__init__.py": "",
    "app/services/ranking.py": `def score(title: str, query: str) -> int:
    return -title.lower().find(query.lower())
`,
    "app/services/search.py": `from sqlalchemy.orm import Session

from app.models import (
    Category,
    Item,
)
from .ranking import score


def search_items(db: Session, query: str) -> list[Item]:
    rows = db.query(Item).join(Category).filter(Item.title.contains(query)).all()
    return sorted(rows, key=lambda row: score(row.title, query))
`,
    "app/main.py": `from fastapi import Depends, FastAPI

from app.database import SessionLocal
from app.schemas import ItemOut
from app.services import search

app = FastAPI()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


@app.get("/api/search", response_model=list[ItemOut])
def search_endpoint(q: str = "", db=Depends(get_db)):
    return search.search_items(db, q)
`,
    "flask_admin/__init__.py": "",
    "flask_admin/views.py": `from flask import Blueprint, jsonify

from app.services.search import search_items

admin_bp = Blueprint("admin", __name__)


@admin_bp.route("/admin/reindex", methods=["POST"])
def reindex():
    return jsonify(count=len(search_items(None, "")))
`,
    "django_site/__init__.py": "",
    "django_site/urls.py": `from django.urls import path

from . import views

urlpatterns = [
    path("reports/", views.report_list),
]
`,
    "django_site/views.py": `from django.http import JsonResponse


def report_list(request):
    return JsonResponse({"reports": []})
`,
  });
}

/** Go module using Gin for the public API, Chi for admin routes, and a GORM model. */
export function createGoRepo(): FixtureRepo {
  return createRepo("go", {
    "go.mod": `module github.com/acme/shop

go 1.24

require (
	github.com/gin-gonic/gin v1.10.0
	github.com/go-chi/chi/v5 v5.2.1
	gorm.io/gorm v1.30.0
)
`,
    "cmd/api/main.go": `package main

import (
	"github.com/gin-gonic/gin"

	"github.com/acme/shop/internal/handlers"
)

func main() {
	r := gin.Default()
	r.GET("/api/search", handlers.Search)
	r.POST("/api/products", handlers.CreateProduct)
	_ = r.Run(":8080")
}
`,
    "internal/handlers/products.go": `package handlers

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/acme/shop/internal/store"
)

func Search(c *gin.Context) {
	c.JSON(http.StatusOK, store.FindProducts(c.Query("q")))
}

func CreateProduct(c *gin.Context) {
	c.Status(http.StatusCreated)
}
`,
    "internal/admin/routes.go": `package admin

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	catalog "github.com/acme/shop/internal/store"
)

func Mount(r chi.Router) {
	r.Get("/admin/stats", func(w http.ResponseWriter, req *http.Request) {
		_ = catalog.FindProducts("")
	})
}
`,
    "internal/store/products.go": `package store

import "github.com/acme/shop/internal/models"

func FindProducts(query string) []models.Product {
	return nil
}
`,
    "internal/models/product.go": `package models

import "time"

type Product struct {
	ID         uint      \`gorm:"primaryKey" json:"id"\`
	Title      string    \`gorm:"index;not null" json:"title"\`
	PriceCents int64     \`gorm:"not null" json:"priceCents"\`
	CreatedAt  time.Time \`gorm:"autoCreateTime" json:"createdAt"\`
}
`,
    // A different module whose name merely starts with ours must not be mistaken for a local package
    "internal/billing/client.go": `package billing

import "github.com/acme/shopify-sdk/internal/store"

var _ = store.New
`,
  });
}

/** Axum service with \`mod\` declarations in main.rs and \`crate::\` imports between modules. */
export function createRustRepo(): FixtureRepo {
  return createRepo("rust", {
    "Cargo.toml": `[package]
name = "shop"
version = "0.1.0"
edition = "2024"

[dependencies]
axum = "0.8"
tokio = { version = "1", features = ["full"] }
`,
    "src/main.rs": `mod handlers;
mod store;

use axum::{routing::get, Router};
use crate::store::ProductStore;

#[tokio::main]
async fn main() {
    let app = Router::new()
        .route("/api/search", get(handlers::search::run))
        .with_state(ProductStore::default());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:3000").await.unwrap();
    axum::serve(listener, app).await.unwrap();
}
`,
    "src/handlers/mod.rs": `pub mod search;
`,
    "src/handlers/search.rs": `use axum::{extract::State, Json};

use crate::store::{Product, ProductStore};

pub async fn run(State(store): State<ProductStore>) -> Json<Vec<Product>> {
    Json(store.all())
}
`,
    "src/store.rs": `#[derive(Clone, Default)]
pub struct ProductStore;

#[derive(serde::Serialize)]
pub struct Product {
    pub title: String,
}

impl ProductStore {
    pub fn all(&self) -> Vec<Product> {
        Vec::new()
    }
}
`,
  });
}

/** A checkout page three components above the file being edited, next to pages that must not win. */
export function createDeepRouteRepo(): FixtureRepo {
  return createRepo("deep-route", {
    "src/components/Leaf.tsx": `export function Leaf() {
  return <span>Total</span>;
}
`,
    "src/components/Panel.tsx": `import { Leaf } from "./Leaf";
export function Panel() {
  return <div><Leaf /></div>;
}
`,
    "src/components/Shell.tsx": `import { Panel } from "./Panel";
export function Shell() {
  return <section><Panel /></section>;
}
`,
    "src/components/Banner.tsx": `export function Banner() {
  return <p>Free shipping</p>;
}
`,
    "src/pages/Checkout.tsx": `import { Shell } from "../components/Shell";
export function CheckoutPage() {
  return <Shell />;
}
`,
    "src/pages/Account.tsx": `import { Banner } from "../components/Banner";
export function AccountPage() {
  return <Banner />;
}
`,
    "src/pages/Home.tsx": `import { Banner } from "../components/Banner";
export function HomePage() {
  return <Banner />;
}
`,
  });
}
