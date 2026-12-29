import React, { useState } from "react";
import { Check, Code2 } from "lucide-react";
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
      <div className="demo-file">{step.file}</div>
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

/** The shop example, told step by step. */
export function DemoGuide({ step }: { step: DemoStep }) {
  const [expanded, setExpanded] = useState(false);
  const scene = scenes[step.index - 1];

  return (
    <aside className="demo-guide story" aria-label="Simulated demo" data-step={step.index}>
      <div className="demo-copy" aria-live="polite" aria-atomic="true">
        <div className="settle" key={step.index}>
          <h1>{scene.title}</h1>
          <p>{scene.body}</p>
        </div>
      </div>
      <ol className="demo-checklist" aria-label="Agent progress">
        {scenes.map((item, i) => (
          <li key={item.progress} aria-current={i + 1 === step.index ? "step" : undefined} data-complete={i + 1 < step.index}>
            <span className="demo-check" aria-hidden>{i + 1 < step.index ? <Check size={15} /> : <i />}</span>
            {item.progress}
          </li>
        ))}
      </ol>
      <button type="button" className="text-btn demo-code-toggle" aria-controls="demo-source"
        aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Code2 size={15} aria-hidden />{expanded ? "Hide code" : "Show code"}
      </button>
      {expanded && <DemoSource key={step.index} step={step} />}
    </aside>
  );
}
