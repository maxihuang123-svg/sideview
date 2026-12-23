import React, { useEffect, useState } from "react";
import { Check, Copy, Cpu, Sparkles, X } from "lucide-react";
import type {
  PreviewState,
  TranslatorConfigUpdate,
  TranslatorProvider,
  TranslatorStatus,
} from "../../shared/types";

interface SettingsSheetProps {
  translator: TranslatorStatus;
  preview: PreviewState;
  onClose: () => void;
  onSaveTranslator: (config: TranslatorConfigUpdate) => Promise<void>;
  onSetPreviewUrl: (url: string | null) => Promise<void>;
}

const T3_ACTION_SNIPPET = JSON.stringify(
  {
    scripts: [
      {
        id: "sideview",
        name: "Sideview Companion",
        command: "npx sideview . --port 4310",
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
  const [copiedT3, setCopiedT3] = useState(false);

  useEffect(() => {
    if (mode !== "ollama") return;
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
  }, [mode, ollamaHost]);

  const handleSaveTranslator = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isCloudProvider(mode)) {
      await onSaveTranslator({
        mode,
        apiModel: models[mode].trim() || DEFAULT_MODELS[mode],
        apiKey: apiKeys[mode]?.trim() || undefined,
        // Only OpenAI-compatible servers use a custom address; null means the provider's own
        apiBaseUrl: mode === "openai" ? apiBaseUrl.trim() || DEFAULT_OPENAI_BASE_URL : null,
      });
      setApiKeys((keys) => ({ ...keys, [mode]: "" }));
    } else {
      await onSaveTranslator({ mode, ollamaHost, ollamaModel: ollamaModel || null });
    }
    setSavedNotice(true);
    window.setTimeout(() => setSavedNotice(false), 1800);
  };

  const handleSavePreview = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSetPreviewUrl(previewInput.trim() || null);
    setSavedNotice(true);
    window.setTimeout(() => setSavedNotice(false), 1800);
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
    <div className="settings-backdrop" onClick={onClose}>
      <div
        className="settings-sheet"
        role="dialog"
        aria-label="Sideview settings"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-head">
          <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
            <Sparkles size={14} style={{ color: "#93c5fd" }} />
            <span className="settings-title">Sideview Settings</span>
          </div>
          <button type="button" className="code-peek-close" onClick={onClose} aria-label="Close settings">
            <X size={15} />
          </button>
        </div>

        <form className="settings-section" onSubmit={handleSaveTranslator}>
          <div className="settings-label">Plain-English translator (0 agent tokens)</div>
          <div className="settings-tabs" role="group" aria-label="Translator">
            {PROVIDER_TABS.map((tab) => (
              <button
                key={tab.mode}
                type="button"
                className={`settings-tab ${mode === tab.mode ? "active" : ""}`}
                aria-pressed={mode === tab.mode}
                onClick={() => {
                  setMode(tab.mode);
                  setSavedNotice(false);
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {mode === "rules" && (
            <p className="settings-hint">
              Instant, offline, zero setup. Translates screens, APIs, logic, and tables automatically using code rules.
            </p>
          )}

          {mode === "ollama" && (
            <div className="settings-fields">
              <input
                className="settings-input"
                aria-label="Ollama address"
                value={ollamaHost}
                onChange={(e) => setOllamaHost(e.target.value)}
                placeholder="http://127.0.0.1:11434"
              />
              {ollamaModels.length > 0 ? (
                <select
                  className="settings-input"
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
                  className="settings-input"
                  aria-label="Ollama model"
                  value={ollamaModel}
                  onChange={(e) => setOllamaModel(e.target.value)}
                  placeholder="Model name (e.g. qwen2.5:3b)"
                />
              )}
              <div className="settings-hint">
                {ollamaReachable === true
                  ? `Found ${ollamaModels.length} local Ollama model${ollamaModels.length === 1 ? "" : "s"}.`
                  : ollamaReachable === false
                    ? "Ollama not detected on this port yet — start Ollama or enter a model name."
                    : "Checking local Ollama…"}
              </div>
            </div>
          )}

          {isCloudProvider(mode) && (
            <div className="settings-fields">
              <input
                className="settings-input"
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
                className="settings-input"
                spellCheck={false}
                aria-label="Model name"
                value={models[mode]}
                onChange={(e) => setModels((all) => ({ ...all, [mode]: e.target.value }))}
                placeholder={DEFAULT_MODELS[mode]}
              />
              {mode === "openai" && (
                <input
                  className="settings-input"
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

          <button type="submit" className="settings-save-btn">
            {savedNotice ? (
              <>
                <Check size={13} /> Applied
              </>
            ) : (
              <>
                <Cpu size={13} /> Save translator
              </>
            )}
          </button>
        </form>

        <form className="settings-section" onSubmit={handleSavePreview}>
          <div className="settings-label">Live app URL (optional override)</div>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              className="settings-input"
              aria-label="Live app URL"
              value={previewInput}
              onChange={(e) => setPreviewInput(e.target.value)}
              placeholder="Auto-detect (e.g. http://localhost:5173)"
            />
            <button type="submit" className="settings-secondary-btn">
              Set
            </button>
          </div>
        </form>

        <div className="settings-section">
          <div className="settings-label">T3 Code one-click sidebar action</div>
          <button type="button" className="settings-secondary-btn full" onClick={() => void copyT3Config()}>
            {copiedT3 ? <Check size={13} /> : <Copy size={13} />}
            <span>{copiedT3 ? "Copied .t3/t3.json snippet!" : "Copy .t3/t3.json action snippet"}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
