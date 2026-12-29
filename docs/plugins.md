# Extending Sideview

- [Add your own view](#add-your-own-view)
- [Live traces from your running app](#live-traces-from-your-running-app-opentelemetry)

## Add your own view

The Overview tab follows the latest work. Each view it can display (Map, Preview, Data and Speed) has a `VisualizationPlugin` and a React component. The plugin reports availability. The header always offers Map and Preview, which include setup instructions for empty projects.

Plugins are part of the source code: you add one in a fork or a pull request. Sideview does not load plugins from npm packages or from the project it is watching, so opening an unknown repository never runs code from it.

### The interface

Defined in [`src/server/brain/plugins.ts`](../src/server/brain/plugins.ts):

```ts
export interface VisualizationPlugin {
  readonly id: ViewMode;
  readonly label: string;
  readonly description: string;
  isAvailable(context: {
    snapshot: RepoGraphSnapshot; // blocks, connections, data models and screens found in the project
    previewAvailable: boolean;
    dataAvailable: boolean;
    speedAvailable: boolean;
  }): boolean;
}
```

`isAvailable` runs on every update, so keep it fast and free of side effects. Return `false` until there is something real to show. An empty view is worse than no view.

### Example: a "Screens" view

This adds a view that lists every screen in the project.

**1. Name the view.** In `src/shared/types.ts`, extend both unions:

```ts
export type ViewMode = "blueprint" | "preview" | "data" | "speed" | "screens";

// in StoryMoment
kind: "blueprint" | "preview" | "data" | "speed" | "screens";
```

**2. Register the plugin.** Add it to `BUILTIN_PLUGINS` in `src/server/brain/plugins.ts`:

```ts
{
  id: "screens",
  label: "Screens",
  description: "Every screen the project offers",
  isAvailable: ({ snapshot }) => snapshot.discoveredRoutes.length > 1,
},
```

`VisualizationRegistry.register()` replaces an existing plugin with the same `id`, which is how you would change when a built-in view appears.

**3. Draw it.** Create `src/client/components/ScreensView.tsx`:

```tsx
import React from "react";

export const ScreensView: React.FC<{ routes: string[] }> = ({ routes }) => (
  <div className="data-container">
    {routes.map((route) => (
      <div key={route} className="record">
        <span className="data-card-title">{route}</span>
      </div>
    ))}
  </div>
);
```

and show it in `src/client/App.tsx`, next to the other views:

```tsx
{view.activeMode === "screens" && <ScreensView routes={view.preview.routes} />}
```

If your view needs data that is not in `VisualState` yet, add a field there and fill it in `composeState()` in `src/server/engine.ts`.

**4. Make it reachable.** Add a title for `screens` to `TITLES` in `src/client/components/StageHead.tsx` and an entry in `VIEWS` in `src/client/components/ViewTabs.tsx`.

```ts
{ mode: "screens", label: "Screens", hint: "Available screens (5)", optional: true },
```

For the keyboard shortcut, add `"5": "screens"` to `MODE_KEYS` in `App.tsx` and include `mode === "screens"` in the optional mode check. Update any other exhaustive mappings flagged by `npm run typecheck`.

**5. Let Overview choose it automatically (optional).** Views are only chosen automatically if `DecisionEngine.decide()` in `src/server/brain/decisionEngine.ts` lists them as a candidate with a score. Without one, people can still open the view themselves.

**6. Check your work.**

```bash
npm run typecheck && npm run build && npm test
```

The browser tests check every built-in view for cut-off content at 320, 360, 420 and 1280 px. Add yours to `VIEW_KEYS` in `tests/e2e.playwright.test.ts`.

## Live traces from your running app (OpenTelemetry)

If your app already produces OpenTelemetry traces, Sideview can show what really happens instead of what the code suggests:

- Blocks and connections that handled real requests are marked **Seen running**, with their typical response time.
- If a route becomes clearly faster or slower while you work, the **Speed** view shows the change.

Start Sideview with `sideview . --traces` to enable `POST /v1/traces` on the printed port. The receiver is off by default. It keeps recent spans in memory. Derived route timings may be saved in `.sideview-cache/` unless you add `--no-cache`. Only send local development traces you are comfortable viewing in this browser.

### Node.js

No code changes are needed:

```bash
npm install @opentelemetry/api @opentelemetry/auto-instrumentations-node

OTEL_EXPORTER_OTLP_PROTOCOL=http/json \
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:4310/v1/traces \
OTEL_METRICS_EXPORTER=none \
OTEL_LOGS_EXPORTER=none \
node --require @opentelemetry/auto-instrumentations-node/register server.js
```

Sideview only accepts traces. The two `none` settings stop the SDK from also trying to send metrics and logs.

If Sideview started on another port because 4310 was busy, use the address it printed.

### Python

The JSON exporter is a separate package, currently a pre-release, and is selected by name:

```bash
pip install --pre opentelemetry-exporter-otlp-json-http

OTEL_TRACES_EXPORTER=otlp_json_http \
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:4310/v1/traces \
opentelemetry-instrument python app.py
```

At the time of writing, `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` alone is [rejected by the Python SDK](https://github.com/open-telemetry/opentelemetry-python/issues/5981). We have not tested this setup ourselves; please open an issue if it needs correcting.

### Other languages, or alongside an existing setup

JSON is an [optional part of the OpenTelemetry specification](https://opentelemetry.io/docs/specs/otel/protocol/exporter/), and not every SDK offers it. The [OpenTelemetry Collector](https://github.com/open-telemetry/opentelemetry-collector/blob/main/exporter/otlphttpexporter/README.md) can translate, and can send the same traces to your usual tool as well:

```yaml
receivers:
  otlp:
    protocols:
      http:
      grpc:

exporters:
  otlphttp/sideview:
    traces_endpoint: http://localhost:4310/v1/traces
    encoding: json

service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [otlphttp/sideview]
```

### What Sideview reads

| Shown in Sideview | Span attributes used |
| --- | --- |
| API block | `http.route`, otherwise `url.path` or `http.target`, plus `http.request.method` or `http.method` |
| Data block | `db.collection.name` or `db.sql.table` |
| Connection | A parent span on one block with a child span on the other |

Some database libraries only record the SQL text and not the table name. Their API blocks still light up, but the data block does not.

A speed change is reported after at least 6 requests to the same route, and only if it is at least 20 % and larger than the usual variation between requests.

### Nothing lights up?

Most SDKs export in the background and stay silent when it fails. Send an empty batch by hand to see what Sideview answers:

```bash
curl -i -X POST http://localhost:4310/v1/traces -H 'Content-Type: application/json' -d '{"resourceSpans":[]}'
```

| Answer | Meaning |
| --- | --- |
| `200` | Sideview is ready. Check that your app sets the protocol: many SDKs, including Node.js, send protobuf by default. `OTEL_LOG_LEVEL=debug` shows export errors in Node.js |
| `400` | The body is not valid JSON |
| `403` | Restart Sideview with `--traces` and send from your local exporter |
| `413` | The batch is larger than 512 KB. Lower `OTEL_BSP_MAX_EXPORT_BATCH_SIZE` |
| `415` | The app sent protobuf. Set `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` |
