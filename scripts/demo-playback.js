// Included only in the single-file Open Day simulation. Its content policy
// blocks network access. Serve the app's reads and controls from memory.
(() => {
  const frames = JSON.parse(document.getElementById("recorded-states").textContent);
  let index = 0;
  let mode = "auto";
  let pinned = false;
  let revision = 1;
  let started = Date.now();

  function state() {
    const frame = frames[index];
    const shift = started - frame.at;
    // Keep relative times meaningful even when the file opens months later.
    const view = JSON.parse(JSON.stringify(frame.modes[mode]), (key, value) =>
      typeof value === "number" && value > 0 && /^(timestamp|\w+At)$/.test(key) ? value + shift : value);
    view.version = revision;
    view.control.pinned = pinned;
    return view;
  }

  // This demo changes only when the viewer presses a button. The app already
  // applies each control response, so the stream only has to announce readiness.
  window.EventSource = class {
    constructor() {
      queueMicrotask(() => this.onopen?.(new Event("open")));
    }
    close() { this.onopen = null; }
  };

  function json(value, status = 200) {
    return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
  }
  window.fetch = async (input, options = {}) => {
    if (typeof input !== "string" || !input.startsWith("/api/")) return json({}, 404);
    const url = new URL(input, "https://simulation.invalid");
    if (url.pathname === "/api/state") return json(state());
    if (url.pathname === "/api/node-snippet") {
      const file = url.searchParams.get("file");
      const snippets = frames[index].snippets;
      return Object.hasOwn(snippets, file) ? json(snippets[file]) : json({}, 404);
    }
    if (options.method !== "POST") return json({}, 404);
    const cmd = JSON.parse(options.body);
    if (url.pathname === "/api/demo") {
      if (!["next", "restart"].includes(cmd.action)) return json({}, 400);
      index = cmd.action === "restart" ? 0 : (index + 1) % frames.length;
      mode = "auto";
      pinned = false;
      started = Date.now();
    } else if (url.pathname === "/api/control") {
      if (cmd.action === "toggle_pin") {
        pinned = !pinned;
      } else if (cmd.action === "set_auto" || cmd.action === "set_mode") {
        const next = cmd.action === "set_auto" ? "auto" : cmd.mode;
        if (!Object.hasOwn(frames[index].modes, next)) return json({}, 400);
        mode = next;
        pinned = false;
      } else return json({}, 400);
    } else return json({}, 403);
    revision++;
    return json(state());
  };
})();
