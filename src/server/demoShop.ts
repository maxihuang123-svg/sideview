import type { IncomingMessage, ServerResponse } from "node:http";

import { products, shopArtwork } from "../shared/demoCatalog.js";

export function serveShop(req: IncomingMessage, res: ServerResponse, stage: number) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'");
  if (!/^127\.0\.0\.1:\d+$/.test(req.headers.host ?? "") || req.method !== "GET") {
    res.writeHead(403).end();
    return;
  }
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://127.0.0.1");
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (url.pathname === "/api/search" || url.pathname === "/api/suggestions") {
    const suggestions = url.pathname.endsWith("suggestions");
    if (stage < (suggestions ? 5 : 3)) {
      res.writeHead(404).end();
      return;
    }
    const term = url.searchParams.get("q")?.trim().toLowerCase() ?? "";
    const items = products.filter((p) => p.inStock && (p.title + " " + p.tags).toLowerCase().includes(term));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(suggestions
      ? { titles: items.slice(0, 3).map((p) => p.title) }
      : { items, ...(stage >= 5 ? { total: items.length } : {}) }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(storefront(stage));
}

function storefront(stage: number) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SoundShop · Simulated store</title>
<style>
  * { box-sizing: border-box }
  body { margin: 0; padding: clamp(16px,4vw,36px); background:#f6f5f0; color:#15201e; font: 14px/1.45 "Segoe UI",system-ui,sans-serif }
  header,.brand,.meta,.line { display:flex; align-items:center; justify-content:space-between; gap:8px }
  header { padding-bottom:16px; border-bottom:1px solid #dcded7 }
  .brand { letter-spacing:-.7px; font-size:19px; font-weight:720 }
  .tag { color:#57635f; font-size:11px; font-weight:600 }
  h1 { margin:24px 0 15px; font-size:clamp(23px,5.5vw,36px); line-height:1.13; letter-spacing:-.05em; font-weight:650 }
  .search-bar { display:flex; align-items:center; background:#fff; gap:10px; height:48px; border-radius:12px; padding:0 15px; border:1px solid #c8d0cb; box-shadow:0 3px 6px #19352808 }
  .search-bar:focus-within { outline:2px solid #258c75 }
  input { flex:1; min-width:0; border:none; font:inherit; outline:none; color:inherit; background:none }
  .line { color:#495751; margin:18px 0 12px; font-size:12px }
  .stock { color:#21634d }
  #grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(150px,100%),1fr)); gap:14px }
  article { min-width:0 }
  .art { display:grid; place-items:center; background:#cadbd1; border-radius:14px; padding:9px; aspect-ratio:1.24; max-height:172px; margin-bottom:10px; overflow:hidden }
  .art svg { width:100%; max-height:100%; max-width:170px }
  .art.buds { background:#e9d8c0 }
  .art.speaker { background:#e8c1a8 }
  .art.cobalt { background:#c7d7e5 }
  .art.cobalt use { color:#374d79 }
  .name { font-weight:650; line-height:1.35; letter-spacing:-.025em; font-size:14px }
  .meta { font-size:12px; margin-top:5px; color:#58655f }
  .meta b { color:#1e2825; font-weight:650 }
  .empty { color:#5f6862; padding:24px 0 }
  @media(max-width:345px) { #grid { grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px } .name { font-size:12px } .meta { font-size:11px } }
</style>
</head>
<body>
<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <defs>${shopArtwork}</defs>
</svg>
<header><div class="brand"><svg width="27" height="24" viewBox="0 0 27 24" fill="none" stroke="#208261" stroke-width="3.5" stroke-linecap="round" aria-hidden="true"><path d="M3 9v6M10 3v18M17 6v12M24 10v4"/></svg>SoundShop</div><span class="tag">Demo store</span></header>
${stage < 4 ? '<h1>Audio gear</h1><p class="empty">The search screen is coming next.</p>' : `
<h1>Find your sound.</h1>
<label class="search-bar">
  <svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
  <input id="q" type="search" aria-label="Search audio gear" value="headphones" placeholder="Search audio gear" autocomplete="off" list="suggestions">
  <datalist id="suggestions"></datalist>
</label>
<div class="line"><span id="count" aria-live="polite"></span><span class="stock">● In stock</span></div>
<section id="grid" aria-label="Search results"></section>
<script>
  const grid = document.getElementById("grid");
  const input = document.getElementById("q");
  const count = document.getElementById("count");
  let revision = 0;
  async function search() {
    const current = ++revision;
    const term = encodeURIComponent(input.value);
    const response = await fetch("/api/search?q=" + term);
    const { items } = await response.json();
    if (revision !== current) return;
    count.textContent = items.length + (items.length === 1 ? " result" : " results");
    grid.innerHTML = items.map(({ art, title, price, category }) =>
      '<article><div class="art '+ art +'"><svg viewBox="0 0 160 126" aria-hidden="true"><ellipse cx="80" cy="113" rx="64" ry="9" fill="url(#shadow)"/><use href="#'+ (art === "cobalt" ? "headset" : art) +'"/></svg></div>' +
      '<div class="name">'+ title +'</div><div class="meta"><span>'+ category +'</span><b>$'+ price +'</b></div></article>'
    ).join("") || '<p class="empty">No matches. Try “studio” or “wireless”.</p>';
    if (${stage >= 5} && input.value) {
      const result = await fetch("/api/suggestions?q=" + term);
      const { titles } = await result.json();
      if (revision === current) document.getElementById("suggestions").replaceChildren(...titles.map(t => new Option(t)));
    }
  }
  input.addEventListener("input", search);
  search();
</script>`}
</body>
</html>`;
}
