# Privacy and storage

For a project-only session with no Sideview disk cache, start with `sideview . --no-cache`. The usual `sideview .` also reads and saves benchmark history and lets you request screenshots.

The following defaults assume no Sideview environment overrides. The terminal prints the active choices. In the browser, open **Privacy & settings** with the gear or the comma key.

| Feature | Default | Enable | Stop |
| --- | --- | --- | --- |
| Local agent activity | Off | `--agent-activity` for action summaries or `--agent-context` for actions and prompt hints | **Turn off sessions and clear replay** or restart without the flag |
| Git status | Off | `--git` | Restart without `--git` |
| Live preview | Off | Set a URL in Settings or use `--preview-url`. `--auto-preview` enables local discovery. | **Disconnect preview** |
| OpenTelemetry | Off | `--traces` and a local exporter | Restart without `--traces` |
| Translator | Offline Rules | Choose a service in Settings or configure it at startup | Save **Rules** |
| Benchmark history and snapshots | On when used | Snapshot capture also requires a connected app and a local browser | Restart with `--no-cache` |

## Default project access

Sideview scans supported project files and watches saves under the selected folder. It parses code, schemas, manifests, project descriptions, workspace metadata and benchmark artifacts. The initial scan is capped at 2,500 files. It does not execute your project scripts. The filesystem watcher can receive filenames for changes that the analyzer discards.

- The scanner skips hidden paths, dependencies and common build folders. It does not follow child symlinks or junctions. Select a narrow project root. Ignore rules are built in and do not implement your `.gitignore`.
- Sideview also supports legacy `.sideview/bench.json`, `benchmark.json` and `benchmarks.json` in the project's `.sideview` folder, plus the cache described below. Running `sideview init` explicitly reads or updates `.t3/t3.json`. Its dry run prints just the proposed action. `sideview doctor` checks the action, executable paths and project and can include absolute paths in its output.
- The dashboard shows project names, relative paths, labels, routes, fields, metrics and recent changes. In **Overview**, selecting a part explains its role. **View code** requests up to 14 lines from an indexed source file up to 512 KiB. In **Map**, clicking a part requests that excerpt directly. A short excerpt can still contain secrets. Replay uses today's source for code details.
- The CLI listens on `127.0.0.1`. Browser API requests are restricted by Host and origin and state, events and snippets use `no-store`. Other local processes can still read state, request available excerpts and screenshots, or change settings. There is no login. Keep the port private. `SIDEVIEW_ALLOWED_HOSTS` is an advanced comma-separated Host allowlist for a proxy. It provides no authentication.

## What the overview can tell you

A save is evidence that a file changed. Sideview cannot tell who changed it. The activity panel groups quick saves to the same topic and shows recent edits to documents, spreadsheets, slides, notebooks, graphics, media, code, tests and settings. It uses short names derived from filenames and recognized code roles. Those names can be sensitive. The feed does not open office documents, pictures or spreadsheets to determine what changed. The separate project analyzer still reads supported source files, descriptions such as README text, manifests and benchmark data.

## Optional agent sessions

**Off** means the session adapters do not look for files, including when a goal is typed manually, a file changes or the browser reconnects. `--no-agent-context` overrides both opt-ins. The browser has no command to grant access.

**Actions only** (`--agent-activity`) reads recent local Claude Code and Codex session files. **These logs can contain private text.** Sideview parses small portions in memory to classify recognized tool calls. The browser gets only the provider, time, broad action and whether the tool reported a result. It receives no prompt, command, argument, response text or session path from these logs. A goal typed in Sideview is still shown. This mode skips Git goals, OpenCode and Cursor. It takes precedence if both opt-ins are passed.

Actions are best effort. Sideview looks for timestamped records from the last 30 minutes. **Agents** shows the last known action per provider. A request over ten minutes old is described as a past request. **Needs you** flags a reported check or build problem until the same provider reports a successful run of that kind or the problem leaves recent activity. Multiple sessions using the same provider share a label. It pairs requests with structured results in the same file. A missing result stays unconfirmed. A successful command does not prove that the entire task is done. Some clients store no compatible local logs. In that case you’ll still see project edits.

**Actions and hints** (`--agent-context`) adds a goal and up to five project file hints when available. This can include the first line of a user prompt, up to 240 characters. Some adapters must inspect candidate session metadata across projects to find the project match. Format and path matching are best effort.

| Source | Locations and selection |
| --- | --- |
| Claude Code | Tails of up to three recent JSONL files in `~/.claude/projects/<encoded-project>/` |
| Codex | Up to eight recent JSONL headers under `~/.codex/sessions/`, then short tails of up to three matching sessions |
| OpenCode | Project `.opencode/` JSON hints and project-matched session, message and part JSON under `~/.local/share/opencode/storage/` |
| Cursor | Recent text, Markdown and JSON hints in project `.cursor/`, skipping known settings, rules and configuration |
| Git fallback | Branch name or a recent commit subject if no session supplies a hint |

The Git fallback is part of `--agent-context`. Separately, `--git` uses local Git commands to show branch, changed files and diff counts. The commands can consult normal Git configuration.

Prompts, manually entered goals and inferred file hints can appear in the local state, heading and recent story. Sideview does not write to session files. **Turn off sessions and clear replay** stops further adapter reads, drops agent actions and passive hints and clears replay history for all connected tabs. The independent project save history remains. A goal you typed yourself remains until cleared. Recently disconnected tabs, captured screenshots and copied text may still show older information. A new opt-in requires a restart.

## Connections

- Sideview has no background telemetry or update checker. Installing via npm contacts the package host and registry. The built-in simulated shop and its API run on a second loopback port, using disposable data and offline labels. Both demos ignore agent, Git, translator, trace and external preview settings. The open-day example supplies synthetic requests and outcomes from memory, and never opens a real session.
- The source command `npm run demo:html` builds an offline copy of the Open Day simulation in `artifacts/sideview-open-day.html`. It includes five synthetic states and sample source excerpts. It accepts no project input. Opening the file starts no server and its content policy blocks network connections. Delete the file to remove the copy.
- A configured preview URL (`SIDEVIEW_PREVIEW_URL` also works) enables reachability checks and an embedded page. Local HTTP(S) and remote HTTPS are accepted without URL credentials, query strings or fragments. `--auto-preview` checks common loopback ports and project port hints. `doctor --probe` checks local app ports and Ollama. A preview or snapshot loads the app, which can run scripts, set cookies and contact its own services. Use trusted URLs.
- Selecting Ollama in Settings checks models on the chosen loopback host. An active model receives the same project metadata as a cloud service. The optional cloud choices are OpenAI or a compatible endpoint, Anthropic and Gemini. Requests include block IDs, kinds, technical names, relative paths, activity, area summaries and connections. Names, including paths, may be sensitive. The translator does not include raw code, goals, session text, screenshots or trace bodies.
- For environment configuration, choose `SIDEVIEW_AI_PROVIDER` (`rules`, `ollama`, `openai`, `anthropic` or `gemini`). Cloud options are `SIDEVIEW_AI_API_KEY`, `SIDEVIEW_AI_MODEL` and for OpenAI-compatible endpoints `SIDEVIEW_AI_BASE_URL`. Ollama uses `SIDEVIEW_OLLAMA_MODEL` and optionally `SIDEVIEW_OLLAMA_HOST`. A key alone does not activate a provider. Verify the destination before entering a key. The server keeps configured keys in memory and omits them from state. Saving Rules clears the stored provider keys and cancels pending requests. This cannot recall data already sent. Remove startup overrides to keep services off after a restart.
- The [optional trace receiver](plugins.md#live-traces-from-your-running-app-opentelemetry) accepts OTLP JSON at `POST /v1/traces`. It uses route and database identifiers and timing. Filter sensitive attributes in your exporter. Only send development data you want shown locally.

## What survives a restart

The project activity list and recognized session activity each hold at most 12 entries. The combined feed shows up to 12 of the most recent entries. Activity, story replay, goals, label refinements and recent traces stay in memory for the process. Sideview does not persist settings in browser storage. Normal browser history and the previewed app's own storage are separate.

| Project path | Contents |
| --- | --- |
| `.sideview-cache/benchmarks-history.json` | Up to 200 metric histories, including identifiers, baselines, recent samples and the last run key. Derived trace timings may be included. |
| `.sideview-cache/snapshots/before.png` and `after.png` | The two most recent requested screenshots of your connected app. Images may contain everything visible on that page. |
| `.sideview-cache/.gitignore` | A wildcard ignore rule created when absent. Check Git status if the cache was already tracked. |

Stop Sideview and delete the project's `.sideview-cache/` to remove saved history and screenshots. `--no-cache` leaves existing files untouched, skips cache reads and writes and disables screenshots. Project benchmark input files are still analyzed in memory. Each demo uses a temporary folder, cleaned up on normal shutdown. If the process is killed abruptly, a `sideview-demo-storefront-*` or `sideview-demo-activity-*` folder may remain in the system temp directory.
