import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Copy, X } from "lucide-react";
import type {
  AgentContextState,
  PreviewState,
  TranslatorConfigUpdate,
  TranslatorProvider,
  TranslatorStatus,
} from "../../shared/types";

interface SettingsSheetProps {
  demo: boolean;
  contextEnabled: boolean;
  activityOnly: boolean;
  contextSource: AgentContextState["source"];
  onDisableContext: () => Promise<boolean>;
  cacheEnabled: boolean;
  gitEnabled: boolean;
  tracesEnabled: boolean;
  translator: TranslatorStatus;
  preview: PreviewState;
  onClose: () => void;
  onSaveTranslator: (config: TranslatorConfigUpdate) => Promise<boolean>;
  onSetPreviewUrl: (url: string | null) => Promise<boolean>;
}

const T3_ACTION_SNIPPET = JSON.stringify(
  {
    scripts: [
      {
        id: "sideview",
        name: "Sideview Companion",
        command: "sideview . --port 4310 --strict-port",
        previewUrl: "http://localhost:4310",
        autoOpenPreview: true,
      },
    ],
  },
  null,
  2
);

type CloudProvider = Exclude<TranslatorProvider, "rules" | "ollama">;

const PROVIDER_TABS: Array<{ mode: TranslatorProvider; label: string }> = [
  { mode: "rules", label: "Rules" },
  { mode: "ollama", label: "Ollama" },
  { mode: "openai", label: "OpenAI" },
  { mode: "anthropic", label: "Anthropic" },
  { mode: "gemini", label: "Gemini" },
];

// Keep in step with DEFAULT_CLOUD_MODELS in src/server/brain/plainEnglish.ts
const DEFAULT_MODELS: Record<CloudProvider, string> = {
  openai: "gpt-4o-mini",
  // claude-3-5-haiku was retired from the Claude API in February 2026
  anthropic: "claude-haiku-5-5",
  gemini: "gemini-2.5-flash-lite",
};

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

function isCloudProvider(mode: TranslatorProvider): mode is CloudProvider {
  return mode in DEFAULT_MODELS;
}

export const SettingsSheet: React.FC<SettingsSheetProps> = ({
  demo,
  contextEnabled,
  activityOnly,
  contextSource,
  onDisableContext,
  cacheEnabled,
  gitEnabled,
  tracesEnabled,
  translator,
  preview,
  onClose,
  onSaveTranslator,
  onSetPreviewUrl,
}) => {
  const [mode, setMode] = useState<TranslatorProvider>(translator.mode);
  const [ollamaHost, setOllamaHost] = useState(translator.ollamaHost ?? "http://127.0.0.1:11434");
  const [ollamaModel, setOllamaModel] = useState(translator.mode === "ollama" ? translator.modelName ?? "" : "");
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [ollamaReachable, setOllamaReachable] = useState<boolean | null>(null);

  const [apiBaseUrl, setApiBaseUrl] = useState(
    (translator.mode === "openai" && translator.apiBaseUrl) || DEFAULT_OPENAI_BASE_URL
  );
  // Models and keys are kept per provider, so a key typed for one is never sent to another
  const [models, setModels] = useState<Record<CloudProvider, string>>(() =>
    isCloudProvider(translator.mode) && translator.modelName
      ? { ...DEFAULT_MODELS, [translator.mode]: translator.modelName }
      : DEFAULT_MODELS
  );
  const [apiKeys, setApiKeys] = useState<Partial<Record<CloudProvider, string>>>({});

  const [previewInput, setPreviewInput] = useState(preview.baseUrl ?? "");
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState("");
  const [previewError, setPreviewError] = useState("");
  const [contextError, setContextError] = useState(false);
  const [copiedT3, setCopiedT3] = useState(false);

  // The native modal makes the background inert and restores focus on close.
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  useEffect(() => {
    if (demo || mode !== "ollama") return;
    let cancelled = false;
    fetch(`/api/ollama-models?host=${encodeURIComponent(ollamaHost)}`)
      .then((r) => (r.ok ? r.json() : { reachable: false, models: [] }))
      .then((res: { reachable: boolean; models: string[] }) => {
        if (cancelled) return;
        setOllamaReachable(res.reachable);
        setOllamaModels(res.models);
        if (res.models.length > 0) {
          setOllamaModel((current) => (res.models.includes(current) ? current : res.models[0]));
        }
      })
      .catch(() => {
        if (!cancelled) setOllamaReachable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, ollamaHost, demo]);

  const handleSaveTranslator = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    let applied: boolean;
    if (isCloudProvider(mode)) {
      applied = await onSaveTranslator({
        mode,
        apiModel: models[mode].trim() || DEFAULT_MODELS[mode],
        apiKey: apiKeys[mode]?.trim() || undefined,
        // Only OpenAI-compatible servers use a custom address; null means the provider's own
        apiBaseUrl: mode === "openai" ? apiBaseUrl.trim() || DEFAULT_OPENAI_BASE_URL : null,
      });
      setApiKeys((keys) => ({ ...keys, [mode]: "" }));
    } else {
      applied = await onSaveTranslator({ mode, ollamaHost, ollamaModel: ollamaModel || null });
      if (mode === "rules") setApiKeys({});
    }
    if (!applied) {
      setError("Could not activate this translator. Check the address and required fields.");
      return;
    }
    setSavedNotice(true);
    window.setTimeout(() => setSavedNotice(false), 1800);
  };

  const handleSavePreview = async (e: React.FormEvent) => {
    e.preventDefault();
    const saved = await onSetPreviewUrl(previewInput.trim() || null);
    setPreviewError(saved ? "" : "Use a local address or an https address, without a password or a “?” part.");
  };

  const copyT3Config = async () => {
    try {
      await navigator.clipboard.writeText(T3_ACTION_SNIPPET);
      setCopiedT3(true);
      window.setTimeout(() => setCopiedT3(false), 1800);
    } catch {
      // ignore clipboard restriction
    }
  };

  return (
    <dialog
      ref={dialog}
      className="settings-sheet"
      aria-label="Sideview settings"
      onKeyDown={(e) => {
        // Some webviews move focus out to the host after the last control.
        // Wrap at the two ends, leaving normal Tab order to the browser.
        if (e.key !== "Tab" || e.ctrlKey || e.metaKey || e.altKey) return;
        const controls = e.currentTarget.querySelectorAll<HTMLElement>(
          "button:enabled, input:enabled, select:enabled, a[href]"
        );
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (e.target === (e.shiftKey ? first : last)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="settings-body">
        <div className="settings-head">
          <h2>Privacy & settings</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close settings">
            <X size={17} aria-hidden />
          </button>
        </div>

        <section className="settings-section" aria-label="Session access">
          <div className="privacy-row">
            <h3>Agent sessions</h3>
            <span role="status">{activityOnly ? "Actions only" : contextEnabled ? "On" : "Off"}</span>
          </div>
          {demo ? (
            <p className="settings-hint">Simulated demo. This example uses sample data and offline rules.
              Session access and external services are disabled.</p>
          ) : contextEnabled ? (
            <>
              {activityOnly ? (
                <p className="settings-hint">Sideview reads recent local Codex and Claude Code logs to summarize tool actions.
                  Prompts, commands, results text and session file paths are hidden.</p>
              ) : (
                <p className="settings-hint">Sideview can read recent Claude Code, Codex, OpenCode and Cursor files
                  and Git goals. Actions, prompts and file hints may appear here. Current source: {contextSource}.</p>
              )}
              <button type="button" className="btn"
                onClick={async () => setContextError(!await onDisableContext())}>
                Turn off sessions and clear replay
              </button>
              {contextError && <p role="alert" className="form-error">Could not stop access. Retry or stop Sideview in your terminal.</p>}
            </>
          ) : (
            <p className="settings-hint">No session logs or prompts are read. You can type a goal in the title.
              To summarize tool actions from local Codex and Claude Code logs, restart with <code>--agent-activity</code>.
              Use <code>--agent-context</code> for actions, prompt text and file hints.</p>
          )}
          <p className="settings-hint">
            {cacheEnabled
              ? demo ? "Snapshots stay in the temporary project." : "Benchmarks and requested screenshots use .sideview-cache. Start with --no-cache to skip it."
              : "Disk cache and screenshots are off."}
            {!demo && (gitEnabled ? " Git status is on." : " Git status is off.")}
            {!demo && (tracesEnabled ? " Trace collection is on." : " Trace collection is off.")}
            {!demo && (gitEnabled || tracesEnabled) && " To turn these off, restart without --git or --traces."}
          </p>
        </section>

        {!demo && <>
        <form className="settings-section" onSubmit={handleSaveTranslator}>
          <div className="privacy-row"><h3>Translator</h3>
            <span>Using {PROVIDER_TABS.find((tab) => tab.mode === translator.mode)?.label}</span>
          </div>
          <p className="settings-hint">Turns file and code names into everyday words.</p>
          <div className="choices settings-tabs" role="group" aria-label="Translator">
            {PROVIDER_TABS.map((tab) => (
              <button
                key={tab.mode}
                type="button"
                className="choice settings-tab"
                aria-pressed={mode === tab.mode}
                onClick={() => {
                  setMode(tab.mode);
                  setSavedNotice(false);
                  setError("");
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {mode === "rules" && (
            <p className="settings-hint">
              Rules work offline. Saving them stops model requests and clears API keys stored for this run.
            </p>
          )}

          {mode !== "rules" && (
            <p className="settings-hint">The selected service receives block names, paths, connections and activity.
              Source snippets, goals and prompt text stay local.</p>
          )}

          {mode === "ollama" && (
            <div className="settings-fields">
              <input
                className="input"
                aria-label="Ollama address"
                value={ollamaHost}
                onChange={(e) => setOllamaHost(e.target.value)}
                placeholder="http://127.0.0.1:11434"
              />
              {ollamaModels.length > 0 ? (
                <select
                  className="input"
                  aria-label="Ollama model"
                  value={ollamaModel}
                  onChange={(e) => setOllamaModel(e.target.value)}
                >
                  {ollamaModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  className="input"
                  aria-label="Ollama model"
                  value={ollamaModel}
                  onChange={(e) => setOllamaModel(e.target.value)}
                  placeholder="Model name (e.g. qwen2.5:3b)"
                />
              )}
              <p className="settings-hint">
                {ollamaReachable === true
                  ? `Found ${ollamaModels.length} local Ollama model${ollamaModels.length === 1 ? "" : "s"}.`
                  : ollamaReachable === false
                    ? "Ollama isn’t answering at this address. Start it or enter a model name."
                    : "Checking local Ollama…"}
              </p>
            </div>
          )}

          {isCloudProvider(mode) && (
            <div className="settings-fields">
              <input
                className="input"
                type="password"
                autoComplete="off"
                spellCheck={false}
                aria-label="API key"
                value={apiKeys[mode] ?? ""}
                onChange={(e) => setApiKeys((keys) => ({ ...keys, [mode]: e.target.value }))}
                placeholder={
                  translator.mode === mode && translator.hasApiKey
                    ? "API key configured (enter to replace)"
                    : "API key (kept in memory only)"
                }
              />
              <input
                className="input"
                spellCheck={false}
                aria-label="Model name"
                value={models[mode]}
                onChange={(e) => setModels((all) => ({ ...all, [mode]: e.target.value }))}
                placeholder={DEFAULT_MODELS[mode]}
              />
              {mode === "openai" && (
                <input
                  className="input"
                  spellCheck={false}
                  aria-label="API base URL"
                  value={apiBaseUrl}
                  onChange={(e) => setApiBaseUrl(e.target.value)}
                  placeholder={DEFAULT_OPENAI_BASE_URL}
                />
              )}
              {!(translator.mode === mode && translator.hasApiKey) && !apiKeys[mode]?.trim() && (
                <p className="settings-hint">Needs an API key. Built-in rules keep working until then.</p>
              )}
            </div>
          )}

          {error && <p role="alert" className="form-error">{error}</p>}
          <button type="submit" className="btn primary">
            {savedNotice ? (
              <>
                <Check size={15} aria-hidden /> Saved
              </>
            ) : (
              "Save translator"
            )}
          </button>
        </form>

        <form className="settings-section" onSubmit={handleSavePreview}>
          <div className="privacy-row"><h3>App preview</h3>
            <span>{preview.autoDetect ? "Finding apps" : preview.baseUrl ? "Address set" : "Off"}</span>
          </div>
          <p className="settings-hint">The browser loads the app and its resources. Only connect an app you trust.</p>
          <div className="input-row">
            <input
              className="input"
              aria-label="Live app URL"
              value={previewInput}
              onChange={(e) => setPreviewInput(e.target.value)}
              placeholder="http://localhost:5173"
            />
            <button type="submit" className="btn">
              Connect
            </button>
          </div>
          {previewError && <p role="alert" className="form-error">{previewError}</p>}
          {(preview.autoDetect || preview.baseUrl) && (
            <button type="button" className="btn" onClick={async () => {
              if (await onSetPreviewUrl(null)) {
                setPreviewInput("");
                setPreviewError("");
              } else setPreviewError("Could not disconnect. Please retry.");
            }}>Disconnect preview</button>
          )}
        </form>
        </>}

        <div className="settings-section">
          <h3>T3 Code sidebar</h3>
          <p className="settings-hint">Adds a button that opens Sideview beside your agent. Paste this into <code>.t3/t3.json</code>.</p>
          <button type="button" className="btn" onClick={() => void copyT3Config()}>
            {copiedT3 ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}
            {copiedT3 ? "Copied" : "Copy T3 Code settings"}
          </button>
        </div>
      </div>
    </dialog>
  );
};
