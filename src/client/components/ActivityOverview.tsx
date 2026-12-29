import React, { useEffect, useState } from "react";
import { ArrowRight, CheckCircle2, ChevronDown, CircleAlert, History, RotateCcw, ShieldCheck } from "lucide-react";
import type { VisualState } from "../../shared/types";
import { activityLines, agentBrief } from "../utils/activity";
import { formatRelative } from "../utils/relativeTime";

interface ActivityProps {
  state: VisualState;
  connected: boolean;
  onAdvance: (action: "next" | "restart") => Promise<boolean>;
  onSettings: () => void;
}

function When({ at }: { at: number }) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()} title={date.toLocaleString()}>
    {Date.now() - at < 12_000 ? "Just now" : formatRelative(at)}
  </time>;
}

export function ActivityOverview({ state, connected, onAdvance, onSettings }: ActivityProps) {
  const [, tick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => tick((n) => n + 1), 10_000);
    return () => window.clearInterval(id);
  }, []);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const demo = state.activityDemo;
  const last = demo && demo.step === demo.total;
  const [latest, ...earlier] = activityLines(state);
  const brief = !demo && state.agentContextEnabled ? agentBrief(state.agentContext.activity) : [];
  const demoNotes = [
    "Two agents are adding reservations for an open day. The visitor guide now asks people to book ahead.",
    "The studio can seat 30 people instead of 24. Next, the agents need to prevent overbooking.",
    "The registration screen now checks whether there’s a free seat.",
    "The check caught a mistake. Visitors could still book a place when every seat was taken.",
    "After another edit, the check reported no error. The next thing to try is booking a full room.",
  ];
  const next = async () => {
    if (busy) return;
    setBusy(true);
    setError(!await onAdvance(last ? "restart" : "next"));
    setBusy(false);
  };
  return (
    <aside className="work-feed" aria-label="Activity overview" data-open={expanded}>
      <div className="work-top">
        <svg viewBox="0 0 32 32" width={28} height={28} fill="none" aria-hidden>
          <rect x="2" y="6" width="28" height="21" rx="5" stroke="currentColor" strokeWidth="2.4" />
          <path d="M12 7v19m5-7 3-4 3 2 3-5" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <strong>Sideview</strong>
        <span>{demo ? "Simulated demo" : state.projectName}</span>
      </div>
      {demo && <p className="work-brief"><span>Demo story</span>{demoNotes[demo.step - 1]}</p>}
      {brief.length > 0 && (
        <p className="work-brief"><span>Recent agent activity</span>{brief.join(" ")}</p>
      )}
      <div className="work-current" data-tone={latest?.tone ?? "normal"} aria-live="polite" aria-atomic="true">
        <div className="work-label">
          {latest?.tone === "error" ? <CircleAlert size={16} /> : latest?.tone === "ok"
            ? <CheckCircle2 size={16} /> : <i aria-hidden />}
          {connected ? latest ? "Latest activity" : "Watching for changes" : "Reconnecting"}
          {latest && <When at={latest.timestamp} />}
        </div>
        <h1>{latest?.title ?? "What’s happening?"}</h1>
        {latest && <div className="work-source">{latest.from}</div>}
        <p>{latest?.note ?? (state.activityOnly || state.agentContextEnabled
          ? "Recent agent actions and file changes will appear here."
          : "Save a document, adjust a design or edit your app. You’ll see a summary here.")}</p>
      </div>
      {earlier.length > 0 && (
        <div className="work-past">
          <h2>Earlier
            {earlier.length > 4 && (
              <button type="button" className="work-more" aria-controls="work-history" aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}>
                {expanded ? "Show fewer" : "Show all " + earlier.length}
              </button>
            )}
          </h2>
          <button type="button" className="work-expand" aria-expanded={expanded} aria-controls="work-history"
            onClick={() => setExpanded(!expanded)}>
            <History size={15} />{expanded ? "Hide earlier activity" : "Earlier activity (" + earlier.length + ")"}
            <ChevronDown size={15} />
          </button>
          <ol id="work-history" className="work-history" aria-label="Earlier activity">
            {earlier.map((line, i) => (
              <li key={line.timestamp + "-" + i} data-tone={line.tone}>
                <span className="work-mark" aria-hidden />
                <div>
                  <strong>{line.title}</strong>
                  <span>{line.from}</span>
                </div>
                <When at={line.timestamp} />
              </li>
            ))}
          </ol>
        </div>
      )}
      {demo ? (
        <div className="work-actions">
          <span>Step {demo.step} of {demo.total}</span>
          <button className="work-next" type="button" onClick={() => void next()} disabled={busy}>
            {last ? <>Start again <RotateCcw size={16} /></> : <>Next update <ArrowRight size={17} /></>}
          </button>
          {error && <span role="alert">Couldn’t load the next step. Try again.</span>}
        </div>
      ) : (
        <button type="button" className="work-privacy" onClick={onSettings}>
          <ShieldCheck size={16} />
          {state.activityOnly ? "Agent actions · Prompts hidden" : state.agentContextEnabled
            ? "Agent actions and session hints on" : "Showing file changes · Agent sessions off"}
        </button>
      )}
    </aside>
  );
}
