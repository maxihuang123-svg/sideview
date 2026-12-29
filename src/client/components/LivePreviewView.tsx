import React, { useEffect, useRef, useState } from "react";
import {
  ChevronsLeftRight,
  Columns2,
  ExternalLink,
  LoaderCircle,
  Monitor,
  RefreshCw,
  Smartphone,
  Tablet,
} from "lucide-react";
import type { PreviewState } from "../../shared/types";

interface LivePreviewViewProps {
  preview: PreviewState;
  demo?: boolean;
  onSelectRoute: (route: string) => void;
  onSetPreviewUrl: (url: string) => Promise<boolean>;
  onCaptureSnapshot?: () => Promise<{ ok: boolean; error?: string }>;
  /** True while showing a past moment; the running app itself can't be rewound */
  replaying?: boolean;
}

const VIEWPORT_WIDTHS = {
  desktop: 1080,
  tablet: 768,
  narrow: 0,
} as const;

type ScaleMode = keyof typeof VIEWPORT_WIDTHS;

const SCALE_OPTIONS: Array<{ mode: ScaleMode; label: string; hint: string; icon: typeof Monitor }> = [
  { mode: "desktop", label: "Desktop", hint: "Desktop width", icon: Monitor },
  { mode: "tablet", label: "Tablet", hint: "Tablet width", icon: Tablet },
  { mode: "narrow", label: "Fit", hint: "Fit to sidebar", icon: Smartphone },
];

const NOTICE_MS = 7000;

/** Keeps the plain-English part of a capture error; raw browser details and commands are dropped. */
function calmSnapshotNotice(error: string | undefined): string {
  const plain = (error ?? "").split(/:\s|\s\(|\n/)[0].trim().replace(/\.$/, "");
  return plain.length > 0 && plain.length <= 80
    ? `${plain}.`
    : "Snapshots aren't available right now.";
}

function snapshotSrc(url: string, updatedAt: number | undefined): string {
  if (!updatedAt || url.startsWith("data:") || url.includes("?")) return url;
  return `${url}?v=${updatedAt}`;
}

interface CompareSliderProps {
  beforeUrl: string;
  afterUrl: string;
}

const CompareSlider: React.FC<CompareSliderProps> = ({ beforeUrl, afterUrl }) => {
  const [split, setSplit] = useState(50);

  return (
    <div className="compare-view">
      <div className="compare-frame">
        <img className="compare-img" src={beforeUrl} alt="Your app before the latest change" draggable={false} />
        <img
          className="compare-img after"
          src={afterUrl}
          alt="Your app after the latest change"
          draggable={false}
          style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}
        />
        <span className="compare-tag after" data-hidden={split < 18}>
          After
        </span>
        <span className="compare-tag before" data-hidden={split > 82}>
          Before
        </span>
        <input
          className="compare-range"
          type="range"
          min={0}
          max={100}
          value={split}
          onChange={(e) => setSplit(Number(e.target.value))}
          aria-label="Compare before and after"
          aria-valuetext={`Showing ${split}% after, ${100 - split}% before`}
        />
        <div className="compare-divider" style={{ left: `${split}%` }} aria-hidden="true">
          <span className="compare-knob">
            <ChevronsLeftRight size={13} />
          </span>
        </div>
      </div>
    </div>
  );
};

export const LivePreviewView: React.FC<LivePreviewViewProps> = ({
  preview,
  demo = false,
  onSelectRoute,
  onSetPreviewUrl,
  onCaptureSnapshot,
  replaying = false,
}) => {
  const [scaleMode, setScaleMode] = useState<ScaleMode>(demo ? "narrow" : "desktop");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [invalidUrl, setInvalidUrl] = useState(false);
  const [urlInput, setUrlInput] = useState(preview.baseUrl ?? "http://localhost:5173");
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [viewportSize, setViewportSize] = useState({ width: 380, height: 460 });

  const [compareOpen, setCompareOpen] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [captureResult, setCaptureResult] = useState<{ ok: boolean; error?: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const beforeUrl = preview.beforeSnapshotUrl ?? null;
  const afterUrl = preview.afterSnapshotUrl ?? null;
  const hasPair = beforeUrl !== null && afterUrl !== null;
  const comparing = compareOpen && hasPair && !preview.authBlocked;
  const showIframe =
    preview.available && preview.embeddable && !preview.authBlocked && preview.fullUrl !== null;
  const canCompare = preview.available && !preview.authBlocked && (onCaptureSnapshot || hasPair);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const update = () => {
      setViewportSize({ width: el.clientWidth || 380, height: el.clientHeight || 460 });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Runs once per finished capture, when the preview state it produced has already arrived
  useEffect(() => {
    if (!captureResult) return;
    if (hasPair) setCompareOpen(true);
    if (!captureResult.ok) setNotice(calmSnapshotNotice(captureResult.error));
    else if (!hasPair) setNotice("Snapshot saved. Compare again after the next change.");
  }, [captureResult]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice, captureResult]);

  const startCompare = async () => {
    if (capturing) return;
    setNotice(null);
    if (!onCaptureSnapshot) {
      setCompareOpen(true);
      return;
    }
    setCapturing(true);
    const result = await onCaptureSnapshot();
    setCaptureResult(result);
    setCapturing(false);
  };

  const submitManualUrl = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = urlInput.trim();
    if (cleaned) void onSetPreviewUrl(cleaned).then((ok) => setInvalidUrl(!ok));
  };

  const virtualWidth = VIEWPORT_WIDTHS[scaleMode];
  const scaleFactor =
    virtualWidth > 0 ? Math.min(1, viewportSize.width / virtualWidth) : 1;

  const shortUpdatedFile = preview.lastUpdatedFile
    ? preview.lastUpdatedFile.split("/").pop()
    : null;

  const inlineNotice =
    notice ?? (replaying && showIframe && !comparing ? "This is your app as it looks right now." : null);

  return (
    <div className="preview-shell" data-empty={!showIframe && !comparing}>
      {preview.available && <div className="preview-bar">
        <div className="preview-url-group">
            <select
              className="preview-route-select"
              aria-label="Preview route"
              value={preview.activeRoute}
              onChange={(e) => onSelectRoute(e.target.value)}
            >
              {Array.from(new Set([preview.activeRoute, ...preview.routes])).map((route) => (
                <option key={route} value={route}>
                  {demo ? "SoundShop" : preview.baseUrl?.replace(/^https?:\/\//, "")}
                  {route}
                </option>
              ))}
            </select>
        </div>

        <div className="preview-controls">
          {comparing ? (
            <button type="button" className="btn compare-btn" onClick={() => setCompareOpen(false)}>
              Back to live
            </button>
          ) : (
            <>
              {showIframe && (
                <div className="choices scale-group" role="group" aria-label="Screen size">
                  {SCALE_OPTIONS.map(({ mode, label, hint, icon: Icon }) => (
                    <button
                      key={mode}
                      type="button"
                      className="choice"
                      title={hint}
                      aria-label={hint}
                      aria-pressed={scaleMode === mode}
                      onClick={() => setScaleMode(mode)}
                    >
                      <Icon size={15} aria-hidden />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              )}
              {canCompare && (
                <button
                  type="button"
                  className="btn compare-btn"
                  title="Compare before and after"
                  aria-label={capturing ? "Capturing snapshot" : "Compare before and after"}
                  aria-busy={capturing}
                  disabled={capturing}
                  onClick={() => void startCompare()}
                >
                  {capturing ? <LoaderCircle size={15} className="spin" aria-hidden /> : <Columns2 size={15} aria-hidden />}
                  <span className="compare-label">{capturing ? "Capturing" : "Compare"}</span>
                </button>
              )}
              {showIframe && (
                <button
                  type="button"
                  className="icon-btn"
                  title="Reload preview"
                  aria-label="Reload preview"
                  onClick={() => setReloadNonce((n) => n + 1)}
                >
                  <RefreshCw size={15} aria-hidden />
                </button>
              )}
            </>
          )}
          {preview.fullUrl && (
            <a
              className="icon-btn"
              href={preview.fullUrl}
              target="_blank"
              rel="noreferrer"
              title="Open live app in browser"
              aria-label="Open live app in browser"
            >
              <ExternalLink size={15} aria-hidden />
            </a>
          )}
        </div>
      </div>}

      {inlineNotice && (
        <div className="preview-notice" role="status" title={inlineNotice}>
          {inlineNotice}
        </div>
      )}

      <div className="preview-viewport" ref={viewportRef}>
        {comparing && (
          <CompareSlider
            beforeUrl={snapshotSrc(beforeUrl, preview.snapshotUpdatedAt)}
            afterUrl={snapshotSrc(afterUrl, preview.snapshotUpdatedAt)}
          />
        )}

        {preview.buildStatus === "updating" && showIframe && !comparing && (
          <div className="preview-updating-pill">Updating…</div>
        )}

        {preview.authBlocked ? (
          <div className="preview-fallback">
            <div className="empty-title">This screen requires sign-in</div>
            <p className="empty-sub">
              {preview.embedBlockReason ?? "Your app asks people to sign in first"}. Sign in from your own browser to see it.
            </p>
            {preview.fullUrl && (
              <a className="btn" href={preview.fullUrl} target="_blank" rel="noreferrer">
                Open the app
                <ExternalLink size={15} aria-hidden />
              </a>
            )}
          </div>
        ) : showIframe && preview.fullUrl ? (
          <iframe
            key={`${preview.fullUrl}-${reloadNonce}`}
            className="preview-iframe"
            title="Live application preview"
            src={preview.fullUrl}
            referrerPolicy="no-referrer"
            // Stays mounted while comparing so the app keeps its place
            inert={comparing}
            style={
              virtualWidth > 0
                ? {
                    width: `${virtualWidth}px`,
                    height: `${Math.ceil(viewportSize.height / scaleFactor)}px`,
                    transform: `scale(${scaleFactor})`,
                  }
                : {
                    width: "100%",
                    height: "100%",
                  }
            }
          />
        ) : preview.available && !preview.embeddable && preview.fullUrl ? (
          <div className="preview-fallback">
            <div className="empty-title">This app can’t be shown here</div>
            <p className="empty-sub">
              {preview.embedBlockReason ?? "Its security settings don’t allow it to appear inside another page."} Sideview leaves those settings alone. Open the app in your browser instead.
            </p>
            <a className="btn" href={preview.fullUrl} target="_blank" rel="noreferrer">
              Open the app
              <ExternalLink size={15} aria-hidden />
            </a>
          </div>
        ) : demo ? (
          <div className="preview-fallback">
            <div className="empty-title">No live app connected</div>
            <p className="empty-sub">Outside apps stay disconnected during a simulation.
              Choose Overview to keep following the work.</p>
          </div>
        ) : (
          <div className="preview-fallback">
            <div className="empty-title">{preview.baseUrl || preview.autoDetect ? "Waiting for your app" : "Connect a running app"}</div>
            <p className="empty-sub">
              {preview.autoDetect
                ? "Looking for a running app on this computer."
                : "Enter the address of an app you trust. Your browser will load it here and refresh it as you work."}
            </p>
            {invalidUrl && <p role="alert" className="form-error">Use a local address or an https address, without a password or a “?” part.</p>}
            <form className="manual-url-form" onSubmit={submitManualUrl}>
              <input
                className="input"
                aria-label="App URL"
                type="url"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="http://localhost:5173"
              />
              <button type="submit" className="btn">
                Connect
              </button>
            </form>
          </div>
        )}
      </div>

      {shortUpdatedFile && showIframe && !comparing && (
        <p className="preview-updated">Last change: {shortUpdatedFile}</p>
      )}
    </div>
  );
};
