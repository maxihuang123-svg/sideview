import React, { useState } from "react";
import { ArrowRight, Braces, Check, Code2, FileCode2, RotateCcw, ShieldCheck } from "lucide-react";
import type { DemoStep } from "../../shared/types";

import { scenes } from "../utils/plainOverview";

// A small, non-executing highlighter for the shop's TS, JSON and Prisma excerpts.
const token = /("[^"]*"|`[^`]*`|\b(?:async|function|const|return|model|export|import|from|await|true|false)\b|\b(?:String|Int|Boolean|Category|Product|Catalog|App|string)\b|\b\d+(?:\.\d+)?\b|@\w+|\b\w+(?=\())/g;

function highlight(line: string) {
  return line.split(token).map((part, i) => {
    if (i % 2 === 0) return part;
    const type = /^["`]/.test(part) ? "literal" : /^[A-Z0-9@]|^string$/.test(part) ? "type"
      : /^(?:async|function|const|return|model|export|import|from|await|true|false)$/.test(part) ? "keyword" : "call";
    return <span className={"token-" + type} key={i}>{part}</span>;
  });
}

function DemoSource({ step }: { step: DemoStep }) {
  const lines = step.source.split("\n");
  const start = step.index === 1 ? 6 : lines.findIndex((line) => !line.startsWith("import ") && line.length > 0);
  return (
    <div className="demo-source" id="demo-source">
      <div className="demo-file">
        {step.file.endsWith(".json") ? <Braces size={16} /> : <FileCode2 size={16} />}
        <span>{step.file}</span>
      </div>
      <pre tabIndex={0} aria-label="Simulated file excerpt">
        <code>{lines.slice(start).map((line, i) => (
          <span className="demo-line" key={i}>
            <span className="demo-number" aria-hidden>{i + 1 + start}</span>
            <span>{highlight(line)}{"\n"}</span>
          </span>
        ))}</code>
      </pre>
    </div>
  );
}

interface DemoGuideProps {
  step: DemoStep;
  onAdvance: (action: "next" | "restart") => Promise<boolean>;
}

export function DemoGuide({ step, onAdvance }: DemoGuideProps) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const scene = scenes[step.index - 1];
  const last = step.index === scenes.length;

  const run = async (action: "next" | "restart") => {
    if (busy) return;
    setBusy(true);
    setExpanded(false);
    setFailed(false);
    setFailed(!await onAdvance(action));
    setBusy(false);
  };

  return (
    <aside className="demo-guide" aria-label="Simulated demo" data-step={step.index} data-expanded={expanded}>
      <div className="demo-brand">
        <svg viewBox="0 0 32 32" width="30" height="30" fill="none" aria-hidden>
          <rect x="2" y="6" width="28" height="21" rx="5" stroke="currentColor" strokeWidth="2.4" />
          <path d="M12 7v19m5-7 3-4 3 2 3-5" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span>Sideview</span>
        <span className="demo-tag">Simulated demo</span>
      </div>

      <div className="demo-story">
        <div className="demo-progress">
          <span>Step {step.index} of {scenes.length}</span>
          <div aria-hidden>{scenes.map((item, i) =>
            <i key={item.title} data-complete={i < step.index} />
          )}</div>
        </div>
        <div className="demo-copy" aria-live="polite" aria-atomic="true">
          <h1>{scene.title}</h1>
          <p>{scene.body}</p>
        </div>
        {!expanded && (
          <ol className="demo-checklist" aria-label="Agent progress">
            {scenes.map((item, i) => (
              <li key={item.progress} aria-current={i + 1 === step.index ? "step" : undefined}
                data-complete={i + 1 < step.index}>
                <span className="demo-check" aria-hidden>{i + 1 < step.index ? <Check size={14} strokeWidth={2.6} /> : i + 1}</span>
                {item.progress}
                {i + 1 === step.index && <span className="demo-current">Now</span>}
              </li>
            ))}
          </ol>
        )}
        <DemoSource key={step.index} step={step} />
      </div>

      <div className="demo-actions">
        <button type="button" className="demo-code-toggle" aria-controls="demo-source"
          aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <Code2 size={15} />{expanded ? "Hide" : "Code"}
        </button>
        {!last && step.index > 1 && (
          <button type="button" className="demo-reset" aria-label="Restart demo" title="Restart demo"
            disabled={busy} onClick={() => void run("restart")}><RotateCcw size={16} /></button>
        )}
        <button type="button" className="demo-next" disabled={busy} aria-busy={busy}
          aria-label={last ? "Run demo again" : "Next demo step: " + scene.next}
          onClick={() => void run(last ? "restart" : "next")}>
          {scene.next} {last ? <RotateCcw size={17} /> : <ArrowRight size={17} />}
        </button>
      </div>
      {failed && <p role="alert" className="settings-error">Could not load the next step. Try again.</p>}
      <div className="demo-local"><ShieldCheck size={15} /> Runs locally · No account needed</div>
    </aside>
  );
}
