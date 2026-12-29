# Sideview

**See what your agents are working on without reading code or tool calls.** Sideview turns a stream of saves and optional agent activity into a short summary. You can see what changed, what happened earlier and where to look if something needs attention.

An agent might be revising a visitor guide, changing a spreadsheet or building a registration screen. When a check reports a problem, Sideview calls it out. Select a part of the app to see how it fits into the work. The code stays one click further away.

<a href="https://github.com/maxihuang123-svg/sideview/releases/download/v0.7.0/sideview-activity.mp4">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/maxihuang123-svg/sideview/v0.7.0/docs/media/activity.png">
    <img width="100%" alt="Recorded Sideview simulation. Two agents plan an open day. A guide, a spreadsheet and a registration screen change. A check reports an error, then a later check finishes cleanly." src="https://raw.githubusercontent.com/maxihuang123-svg/sideview/v0.7.0/docs/media/activity.webp">
  </picture>
</a>

[Watch the 26-second overview](https://github.com/maxihuang123-svg/sideview/releases/download/v0.7.0/sideview-activity.mp4) · [Still image](https://raw.githubusercontent.com/maxihuang123-svg/sideview/v0.7.0/docs/media/activity.png) · [Release and checksums](https://github.com/maxihuang123-svg/sideview/releases/tag/v0.7.0)

## Try it in a minute

Use Node.js 20+ and npm. Paste this into a terminal from any folder. npm downloads the package from the **GitHub release** and installs its dependencies. Sideview runs locally in a browser or the T3 Code sidebar. No account or API key is required.

```sh
npm exec --yes --package=https://github.com/maxihuang123-svg/sideview/releases/download/v0.7.0/sideview-0.7.0.tgz -- sideview --demo
```

Open the address in the terminal, usually `http://localhost:4310`. Choose **Next update** to follow two simulated agents as they try to prevent overbooking at an open day. Notice how a change behind the scenes points back to the registration screen. Watch the first check report a problem, then see the outcome of the next one.

This is a **simulation**. The project files are disposable and the agent requests and results are invented. The notes marked **Demo story** explain the example. The activity panel and project map use the same local rules as a real project. Press Ctrl+C to stop and remove the temporary project.

## Follow your own work

Install the release once, then start Sideview in the folder where you work.

```sh
npm install --global https://github.com/maxihuang123-svg/sideview/releases/download/v0.7.0/sideview-0.7.0.tgz
cd /path/to/your/project
sideview .
```

| What you want to see | Command | What Sideview reads |
| --- | --- | --- |
| What changed in my folder? | `sideview .` | Project files only. A save alone doesn’t identify its author. |
| What are the agents doing between saves? | `sideview . --agent-activity` | Also reads recent local Claude Code and Codex session logs. Shows broad actions and reported outcomes. Keeps prompts and commands out of the dashboard. |
| What goal are they working toward? | `sideview . --agent-context` | Also looks for prompt text, file hints and Git goals. Recent prompts can appear on screen. |

The default works for documents, spreadsheets, slides, designs, notebooks and software projects. Sideview uses file names and recognized code roles to summarize edits. It can’t infer the precise change to a paragraph or a spreadsheet cell. A recognized tool request can tell you an agent started a check. A result appears only when Sideview can match it to a reported outcome. Tools and agents without compatible local logs still appear through project edits.

Leave **Auto** on to see the latest activity and recent steps. When several agent actions arrive, a short summary groups them by provider. Sessions using the same provider share a label. In a narrow sidebar, select **Earlier activity**. Type your own goal in the title at any time. When Sideview can trace a change back to a screen, **Where to look** suggests what to check. Possible connections are labeled separately. Choose a part to understand its role, then **View code** if you want the source.

## Explore an app

For a second simulation, run `sideview --demo shop`. Follow an agent adding search to SoundShop. Choose **Check stock**, then **Connect search**. Select **Search results** to see how the two checks fit together. Choose **Try the shop** and replace `headphones` with `studio`. Three matches become one.

[![Simulated shop showing search, suggestions, a stock check and the product list](https://raw.githubusercontent.com/maxihuang123-svg/sideview/v0.7.0/docs/media/sideview.png)](https://github.com/maxihuang123-svg/sideview/releases/download/v0.7.0/sideview-demo.mp4)

[Watch the 33-second shop walkthrough](https://github.com/maxihuang123-svg/sideview/releases/download/v0.7.0/sideview-demo.mp4) · [Animated version](https://raw.githubusercontent.com/maxihuang123-svg/sideview/v0.7.0/docs/media/sideview.webp)

The shop has working local search endpoints and synthetic products. Sideview analyzes changes to the sample code, API and data model. The five timing samples are illustrative. Both demos work offline once installed.

Larger projects start with a map of the main areas. Sideview switches to the active files when you edit them and returns to the overview after two quiet minutes. Use the history button to replay a recent change to the map. Code excerpts always show the current file.

| View | What you can do |
| --- | --- |
| **Blueprint** | Follow a screen through an API to the code and data it uses. Inspect up to six active blocks or explore a project area. |
| **Live** | Connect a running app in Settings or use `sideview . --preview-url http://localhost:5173`. Switch viewport sizes or compare two screenshots. |
| **Data** | Explore models and their relationships. Switch between plain names and field types. |
| **Speed** | Compare measurements when the project supplies benchmark data. Noisy comparisons are marked. |

Sideview infers connections from code. It can miss dynamic routes and calls. [Optional OpenTelemetry traces](docs/plugins.md#live-traces-from-your-running-app-opentelemetry) add evidence from a running app.

## What stays private

By default Sideview reads project files, uses offline labels and serves the browser on loopback. **Agent sessions, Git status, port discovery and trace collection are off.** The Settings panel shows what is active.

- **Turn off sessions and clear replay** stops access and removes agent activity and replay history for the current process. `--no-agent-context` overrides both session flags on startup. If both opt-ins are present, `--agent-activity` keeps prompt text hidden.
- Benchmark history and requested screenshots can persist in `.sideview-cache/`. Use `--no-cache` to skip these reads and writes and disable screenshots.
- Connecting an app or selecting a model can make network requests. Optional AI labels send project metadata, including paths and block names. Source excerpts and goals stay out of translator requests.
- Local software can access the dashboard and request source snippets. Keep the port private and check the screen before sharing it.

Read the [privacy and storage guide](docs/privacy.md) for precise file access, outbound requests, environment settings and cleanup.

## T3 Code and keyboard controls

With `sideview` on your PATH, run `sideview init --dry-run` in the project to see the action, then `sideview init` to add **Sideview Companion** to `.t3/t3.json`. Existing scripts are preserved. The [example action](t3.example.json) uses a fixed port. Change it with `sideview init --port 4400`.

| Key | Action |
| --- | --- |
| `1` `2` `3` `4` | Blueprint, Live, Data, Speed |
| `A` | Follow changes automatically |
| `P` | Pin or unpin the current view |
| `,` | Open or close Settings |
| `Esc` | Close the top panel or leave replay |

Run `sideview --help` for flags or `sideview doctor --json` for a local diagnostic. Add `--probe` to check common local app ports and Ollama. With the normal watch command, a busy port falls back to another one unless you specify `--strict-port`.

## Supported projects

| Area | Examples |
| --- | --- |
| Web | React, Next.js, Express, Fastify, Hono, tRPC, GraphQL, Node.js, HTML and JavaScript |
| Mobile | Swift and Kotlin files by role, React Native modules |
| Services | FastAPI, Flask, Django, SQLAlchemy, Gin, Chi, Echo, GORM, Axum and Actix |
| Data | Prisma, Drizzle, SQL, Supabase and GraphQL types |
| Benchmarks | Vitest, Tinybench, Hyperfine, Autocannon, bundle sizes and simple JSON |

For a custom measurement, save a file such as `benchmarks/search.bench.json` before and after a change. The first run sets the baseline.

```json
{ "name": "Search response time", "value": 34, "unit": "ms", "samples": 100, "variancePercent": 2.4 }
```

**Before/after screenshots** require the optional `playwright-core` peer next to Sideview and an existing Chrome or Chromium executable. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` on Windows or Linux. No browser is downloaded by Sideview.

## Develop locally

```sh
git clone https://github.com/maxihuang123-svg/sideview.git
cd sideview
npm ci --prefer-offline
npm run typecheck
npm run build
npm run demo
```

Run `npm test` for the full suite, `npm run test:e2e` for the browser checks and `npm run bench:self` for the 120-file performance test. Browser tests skip when no supported executable is found. Check the reported count.

The [analyzer](src/server/analyzer) builds a project graph. The [engine](src/server/engine.ts) chooses the view and streams changes to the [React client](src/client). See the [extension guide](docs/plugins.md), [release checklist](docs/releasing.md) and [changelog](CHANGELOG.md).

[MIT license](LICENSE) · Sideview Contributors
