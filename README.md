# Sideview

**See what your agents are doing without reading code or tool calls.** Sideview watches a project folder and explains what changed. Turn on local agent activity to see who requested a step and whether a check reported a problem.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/activity.png">
  <img width="100%" alt="Simulated open day. Two agents change a guide, a spreadsheet and a booking rule. A check catches an overbooking problem and the next check passes." src="docs/media/activity.webp">
</picture>

[Try the offline demo](https://github.com/maxihuang123-svg/sideview/releases/download/v0.8.0/sideview-open-day.html) · [Watch the 26-second walkthrough](https://github.com/maxihuang123-svg/sideview/releases/download/v0.8.0/sideview-activity.mp4) · [Still image](docs/media/activity.png) · [Release and checksums](https://github.com/maxihuang123-svg/sideview/releases/tag/v0.8.0)

## Try it in a minute

**No installation needed.** [Download the Open Day simulation](https://github.com/maxihuang123-svg/sideview/releases/download/v0.8.0/sideview-open-day.html), open the HTML file in a browser and choose **Next update**. Follow two simulated agents as they change a visitor guide, a room-capacity spreadsheet and a booking rule. A check catches an overbooking problem. See what changes before the check passes.

The file works offline and only contains the example. To try the full app with Node.js 20+ and npm, run this from any folder. No account or API key is required.

```sh
npm exec --yes --package=https://github.com/maxihuang123-svg/sideview/releases/download/v0.8.0/sideview-0.8.0.tgz -- sideview --demo
```

Open the address printed in the terminal, usually `http://localhost:4310`. Select **Registration screen** to see how the booking rule affects visitors.

Both CLI demos use temporary files and simulated agent activity. The overview and map use the same local analysis as a real project. Press Ctrl+C to stop and remove the temporary project.

## Follow your own work

Install the release once, then start Sideview in the folder where you work.

```sh
npm install --global https://github.com/maxihuang123-svg/sideview/releases/download/v0.8.0/sideview-0.8.0.tgz
cd /path/to/your/project
sideview .
```

| What you want to see | Command | What Sideview reads |
| --- | --- | --- |
| What changed in my folder? | `sideview .` | Project files only. A save alone doesn’t identify its author. |
| What are the agents doing between saves? | `sideview . --agent-activity` | Also reads recent local Claude Code and Codex session logs. Shows broad actions and reported outcomes. Keeps prompts and commands out of the dashboard. |
| What goal are they working toward? | `sideview . --agent-context` | Also looks for prompt text, file hints and Git goals. Recent prompts can appear on screen. |

The default works for documents, spreadsheets, slides, designs, notebooks and software projects. Sideview uses file names and recognized code roles to summarize edits. It can’t infer the precise change to a paragraph or a spreadsheet cell. A recognized tool request can tell you an agent started a check. A result appears only when Sideview can match it to a reported outcome. Tools and agents without compatible local logs still appear through project edits.

In **Overview**, the headline explains the latest change. **Agents** shows the last known action for each provider, grouping sessions that use the same one. **Needs you** flags a check or build that reported a problem. **Where to look** suggests a screen you can try after an edit. Expand **Earlier activity** for the sequence of events.

Choose the project title to set your own goal. Select a part of the map in Overview to learn its role, then choose **View code** if you want the source. In the separate **Map** tab, selecting a part opens the excerpt immediately.

## Explore an app

For a second simulation, run `sideview --demo shop`. Follow an agent adding search to SoundShop. Choose **Check stock**, then **Connect search**. Select **Search results** to see how the two checks fit together. Choose **Try the shop** and replace `headphones` with `studio`. Three matches become one.

[![SoundShop simulation showing how the search results depend on names, stock and product data](docs/media/sideview.png)](docs/media/sideview.webp)

[Watch the shop simulation](docs/media/sideview.webp) · [Download the 34-second walkthrough](https://github.com/maxihuang123-svg/sideview/releases/download/v0.8.0/sideview-demo.mp4)

The shop has working local search endpoints and synthetic products. Sideview analyzes changes to the sample code, API and data model. The five timing samples are illustrative. Both demos work offline once installed.

Larger projects start with a map of the main areas. Sideview follows recent edits and returns to the project map after two quiet minutes. Choose **Earlier moments** to revisit the map at an earlier point. Code excerpts always show the current file.

| View | What you can do |
| --- | --- |
| **Map** | Follow a screen through an API to the code and data it uses. Inspect up to six active blocks or explore a project area. |
| **Preview** | Connect a running app in Settings or use `sideview . --preview-url http://localhost:5173`. Switch viewport sizes or compare two screenshots. |
| **Data** | Explore models and their relationships. Choose **Technical names** to see field names and types. |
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
| `1` `2` `3` `4` | Map, Preview, Data, Speed |
| `A` | Return to Overview and follow changes |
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

Run these commands from the root of the source checkout.

```sh
npm ci --prefer-offline
npm run typecheck
npm run build
npm run demo
```

Use `npm run demo -- shop` for the shop simulation. To follow another folder with the local build, run `npm start -- /path/to/your/project`, optionally with `--agent-activity`.

**Make a demo anyone can open.** Run `npm run demo:html` in this checkout after installing dependencies. Open `artifacts/sideview-open-day.html` in a browser. The file includes the five simulated updates, the interactive map and sample code. It works offline without Node.js or a running server. It can only replay the built-in example.

Run `npm test` for the full suite, `npm run test:e2e` for the browser checks and `npm run bench:self` for the 120-file performance test. Browser tests skip when no supported executable is found. Check the reported count.

The [analyzer](src/server/analyzer) builds a project graph. The [engine](src/server/engine.ts) chooses the view and streams changes to the [React client](src/client). See the [extension guide](docs/plugins.md), [release checklist](docs/releasing.md) and [changelog](CHANGELOG.md).

[MIT license](LICENSE) · Sideview Contributors
