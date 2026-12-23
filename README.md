# Sideview

A live picture of what your AI coding agent is building, in plain English, next to the agent.

Sideview watches your project folder and draws what is happening: which screens, APIs, logic and data exist, how they connect, what the running app looks like and whether it got faster. It was designed for **T3 Code's browser sidebar** and works in any browser. It runs independently of Claude Code, Codex, OpenCode, Cursor or your editor and uses **no coding-agent tokens**.

## What it shows

| View | What you see |
| --- | --- |
| **Blueprint** | The main areas of your project and how they connect. While files are being edited, the up to 6 blocks around that work. Click one to see its real code. |
| **Live** | Your running app, following the screen the agent is editing, at desktop, tablet or sidebar width. |
| **Data** | Tables and models with friendly names, or real types with one click. |
| **Speed** | Real before-and-after measurements with a trend line. Hidden until there are real numbers. |

Sideview picks the most useful view on its own. Choose or pin one at any time.

### Opening an existing project

Sideview starts with an **Overview**: the project's own name and description, and two to five areas such as *Interface*, *Server* or *iOS App*. Each area shows what is inside and how many files it has. Click it to go through its files.

As soon as a file is edited, the Blueprint switches to the **active files**. Two minutes after the last edit it returns to the overview. The switch above the drawing lets you choose yourself, and **Auto** hands the choice back to Sideview. Projects with up to 6 blocks fit on one drawing and need no overview.

The name and description come from `package.json`, an app manifest, `app.json` or the README. Tests, docs, examples, scripts and similar folders are left out of the Blueprint.

Also included:

- **Story Replay**: open the history icon, pick an earlier moment and step through how the project got here. **Back to Live** returns to the present.
- **Before/After Compare**: take a picture of your app, take another after the next change and compare them with a slider.
- **Live traces**: if your app sends OpenTelemetry traces, blocks and connections light up with real response times. See [Live traces](docs/plugins.md#live-traces-from-your-running-app-opentelemetry).
- **Honest gaps**: Sideview tells you when an app refuses to be embedded, needs a sign-in, or when a benchmark is too noisy to trust. It never fills in made-up results.

## Quick start

You need Node.js 20 or newer. Sideview is not published on npm yet, so start from a copy of this repository:

```bash
npm install
npm run build
```

### See the demo

```bash
npm run demo
```

This starts a small temporary shop project with a simulated agent. Open `http://localhost:4310` and press **Next** to move through the story at your own pace.

### Watch your own project

```bash
npm start -- /path/to/your/project
```

Open the address it prints. If port 4310 is busy, Sideview uses the next free one (`--strict-port` turns that off).

### One click in T3 Code

Make the `sideview` command available once, then add it to your project:

```bash
npm link                           # inside this repository
cd /path/to/your/project
npx sideview init                  # add --dry-run to only see the result
```

`init` adds a **Sideview Companion** action to `.t3/t3.json`. Your other scripts and settings stay as they are, and running it twice changes nothing. To add it by hand, copy [t3.example.json](t3.example.json).

### Something not working?

```bash
npx sideview doctor                # add --json for scripts
```

This checks Node.js, file watching, your project, your running app, Ollama and screenshots. It changes nothing.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `1` `2` `3` `4` | Blueprint, Live, Data, Speed |
| `A` | Follow the agent automatically, including the Blueprint's Overview or Active files |
| `P` | Pin or unpin the current view |
| `,` | Open or close settings |
| `Esc` | Close the top panel, then leave replay |

## What it understands

| Area | Supported |
| --- | --- |
| Web and TypeScript | React, Next.js (App and Pages Router, server actions, middleware), Express, Fastify, Hono, tRPC, GraphQL, plain Node.js servers, plain HTML and JavaScript |
| Mobile | Swift and Kotlin files by role, React Native modules |
| Other languages | Python (FastAPI, Flask, Django, SQLAlchemy), Go (Gin, Chi, Echo, GORM), Rust (Axum, Actix) |
| Data | Prisma, Drizzle, SQL, Supabase, GraphQL types |
| Projects | npm-style workspaces, with `@/` aliases per app |
| Benchmarks | Vitest, Tinybench, Hyperfine, Autocannon, bundle sizes, or [simple JSON](#your-own-measurements) |

Sideview reads code without running it. Routes put together while the app runs, such as a shared prefix on a router group, are shown without that prefix.

### Your own measurements

Save a file such as `benchmarks/search.bench.json` before and after a change:

```json
{ "name": "Search speed", "value": 34, "unit": "ms", "samples": 100, "variancePercent": 2.4 }
```

The first run becomes the baseline. Failed runs are rejected and noisy ones are marked.

## Plain-English translator

Built-in rules name every block instantly and offline. If you want smoother wording, click the gear icon and choose one of five options. No restart is needed.

| Provider | Default model | Needs |
| --- | --- | --- |
| **Rules** (default) | none | Nothing |
| **Ollama** | your choice | Ollama running on your machine |
| **OpenAI**, or any compatible API | `gpt-4o-mini` | API key |
| **Anthropic** | `claude-haiku-5-5` | API key |
| **Gemini** | `gemini-2.5-flash-lite` | API key |

You can also set these before starting: `SIDEVIEW_AI_PROVIDER`, `SIDEVIEW_AI_API_KEY`, `SIDEVIEW_AI_MODEL`, `SIDEVIEW_AI_BASE_URL`, `SIDEVIEW_OLLAMA_MODEL`, `SIDEVIEW_OLLAMA_HOST`.

## Before/After Compare

Compare uses the free `playwright-core` package together with the Chrome you already have. Nothing is downloaded.

It is already installed in a copy of this repository. If you add Sideview to a project as a package, install `playwright-core` in the same place. To use a different browser, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`. This is required on Windows and Linux, where Chrome is not found automatically.

## Privacy

- Sideview runs on your machine, listens only on `127.0.0.1` and never edits your code.
- To know what the agent is working on, it reads recent local session files of Claude Code, Codex, OpenCode and Cursor. Turn this off with `--no-agent-context`.
- A cloud translator receives your current goal and the names, file paths and connections of the visible blocks. It never receives file contents. API keys are kept in memory only.
- Benchmark history and screenshots are saved in `.sideview-cache/` inside the watched project. The folder hides itself from Git.

## How it works

```
your project ──► watcher ──► analyzer ──► slicer ──────► decision engine ──► browser
 (files, Git)    groups      blocks and   the 6 blocks   picks the view      updates live
                 saves       connections  that matter
                                               ▲
          running app · benchmarks · agent context · OpenTelemetry traces
```

| Folder | Role |
| --- | --- |
| `src/server/analyzer` | Reads code into blocks, connections and data models |
| `src/server/observers` | Running app, benchmarks, Git, agent context, traces, screenshots |
| `src/server/brain` | Chooses the view, writes the wording, registers views |
| `src/server/engine.ts`, `server.ts` | Combine everything and stream it to the browser |
| `src/client` | The React interface |

To add a view of your own, read [docs/plugins.md](docs/plugins.md).

## Development

```bash
npm run typecheck
npm run build
npm test             # everything, including real-browser tests
npm run test:e2e     # only the browser tests
npm run bench:self   # speed and memory budget on a 120-file project
```

The browser tests use your installed Chrome and are skipped if none is found. `bench:self` fails if an update takes longer than 500 ms (95th percentile, not counting the 320 ms pause that groups several saves) or if memory reaches 150 MB.

## License

MIT
