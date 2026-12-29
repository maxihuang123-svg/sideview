# Sideview changes

## 0.8.0

- **Overview** starts with the latest activity. See each agent’s last reported step, check for problems and expand earlier activity when you need it.
- **Map** and **Preview** replace the Blueprint and Live labels. The new tabs, shared demo controls and privacy panel work in a narrow sidebar and on desktop. The interface follows your system’s light or dark appearance.
- **Preview** distinguishes a disconnected app, a pending connection, sign-in and blocked embedding. No additional services or session access are enabled.
- **Try the offline demo.** [Download Open Day](https://github.com/maxihuang123-svg/sideview/releases/download/v0.8.0/sideview-open-day.html) or run `npm run demo:html` from source to make a single interactive HTML file. It includes the synthetic project, the viewer and license notices.

### Upgrading from 0.7.0

The CLI flags and privacy defaults are unchanged. The old **Auto** view is now **Overview**. Install the [0.8.0 package](https://github.com/maxihuang123-svg/sideview/releases/download/v0.8.0/sideview-0.8.0.tgz), restart Sideview and refresh any open dashboards.

## 0.7.0

- **See what changed across a project.** The new activity overview covers writing, spreadsheets, design, analysis and software. The optional `--agent-activity` mode groups recent Codex and Claude Code tool requests into plain-language actions and separates results from requests. Prompt text and raw commands stay out of this mode’s dashboard.
- **See two agents work together.** Run `sideview --demo` to follow an open-day guide, a room-capacity spreadsheet and a booking check. The agents, story and outcomes are simulated.
- **Understand the work without reading code.** Auto explains changes in everyday language. Select a part to see its purpose and connections. Where to look traces a change back to a screen you can check. Code and field types are available on request.
- **Follow one change end to end.** Run `sideview --demo shop` for a six-step SoundShop demo that pairs sample files with the actual Sideview analyzer, a working local shop and five simulated timings. Inspect a block, try a search and replay the story. It runs offline once installed.
- **Project-only startup.** Session prompts, Git status, port discovery and incoming traces are off by default. The terminal and Settings report access. Stop session reads and clear the replay without restarting.
- **Control local storage.** Use `--no-cache` to skip stored measurements and screenshots. Source previews are restricted to indexed project files. Child symlinks, hidden paths and cross-origin browser API requests are restricted.
- **Choose a translator explicitly.** Provider requests omit goals, session prompts and source text. Selecting Rules stops requests and clears the server's stored API keys.
- **Install the built CLI.** The package includes the browser bundle, compiled server, third-party notices, MIT license and guides. It needs no install-time build of Sideview.

### Upgrading from 0.6.0

Use `--agent-activity` for action summaries or `--agent-context` for actions, local agent prompts and Git goals, `--git` for working tree status, `--auto-preview` for local app discovery and `--traces` for OTLP JSON. A fixed `--preview-url` still works. For local diagnostics with network probes, use `sideview doctor --probe`. For cloud or Ollama labels, explicitly select the provider in Settings or with `SIDEVIEW_AI_PROVIDER`.

Install the CLI on your PATH before running `sideview init`. The T3 action now invokes the installed command with `--strict-port` to keep its preview URL in sync. See the [privacy guide](docs/privacy.md) before enabling integrations.

## 0.6.0

Initial source release with a live project map, data view, running app preview, story replay and measurement comparisons.
