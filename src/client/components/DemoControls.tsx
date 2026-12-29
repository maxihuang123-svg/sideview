import React, { useLayoutEffect, useRef, useState } from "react";
import { ArrowRight, RotateCcw } from "lucide-react";

interface DemoControlsProps {
  step: number;
  total: number;
  /** Explains the example. It belongs to the simulation, not to the product around it. */
  note?: string;
  next: string;
  nextLabel?: string;
  onAdvance: (action: "next" | "restart") => Promise<boolean>;
}

/** The one place that drives a simulation, shared by both demos. */
export function DemoControls({ step, total, note, next, nextLabel, onAdvance }: DemoControlsProps) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const last = step === total;
  const strip = useRef<HTMLElement>(null);

  // The text can wrap in a sidebar. Leave the actual height of the strip free
  // for Next, even with details open or the browser zoomed in.
  useLayoutEffect(() => {
    const el = strip.current!;
    const body = el.parentElement!;
    const measure = () => body.style.setProperty("--demo-height", el.offsetHeight + "px");
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      observer.disconnect();
      body.style.removeProperty("--demo-height");
    };
  }, []);

  const run = async (action: "next" | "restart") => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    setFailed(!await onAdvance(action));
    setBusy(false);
  };

  return (
    <section ref={strip} className="demo-controls" aria-label="Demo controls">
      <div className="demo-progress" aria-hidden><i style={{ transform: `scaleX(${step / total})` }} /></div>
      {note && <p className="demo-note">{note}</p>}
      {failed && <p role="alert" className="form-error">Couldn’t load the next step. Try again.</p>}
      <div className="demo-actions">
        <span className="demo-step">Step {step} of {total}</span>
        {!last && step > 1 && (
          <button type="button" className="icon-btn demo-reset" aria-label="Restart demo" title="Restart demo"
            disabled={busy} onClick={() => void run("restart")}><RotateCcw size={16} aria-hidden /></button>
        )}
        <button type="button" className="btn primary demo-next" disabled={busy} aria-busy={busy}
          aria-label={last ? undefined : nextLabel} onClick={() => void run(last ? "restart" : "next")}>
          {last ? <>Start again <RotateCcw size={15} aria-hidden /></> : <>{next} <ArrowRight size={15} aria-hidden /></>}
        </button>
      </div>
    </section>
  );
}
