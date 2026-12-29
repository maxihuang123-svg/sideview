import React from "react";
import { motion } from "motion/react";
import type { SpeedState } from "../../shared/types";
import { TrendSparkline } from "./TrendSparkline";

interface SpeedViewProps {
  speed: SpeedState;
  simulated?: boolean;
  heading: "h2" | "h3";
}

export const SpeedView: React.FC<SpeedViewProps> = ({ speed, simulated = false, heading: Heading }) => {
  const run = speed.latest;

  if (!run) {
    return (
      <div className="empty-canvas">
        <div className="empty-title">Nothing to compare yet</div>
        <p className="empty-sub">
          {simulated ? "The last step of this demo compares five simulated timings."
            : "Save two benchmark results in the project to compare them here."}
        </p>
      </div>
    );
  }

  const maxVal = Math.max(run.beforeValue, run.afterValue, 0.001);
  const share = (value: number) => Math.max(2, Math.round((value / maxVal) * 100)) + "%";
  const tone = run.noisy ? "neutral" : run.improved ? "good" : "warn";
  const lower = run.afterValue < run.beforeValue;

  const deltaLabel = run.noisy ? "Too much variation to tell"
    : run.deltaPercent === 0 ? "Unchanged"
    : `${lower ? "↓" : "↑"} ${Math.abs(run.deltaPercent)}% ${lower ? "lower" : "higher"}`;

  const trend = (run.trend ?? []).filter(Number.isFinite);

  return (
    <div className="speed-container" data-tone={tone}>
      <div className="speed-hero">
        <Heading>{run.name}</Heading>
        <span className="speed-big">{run.afterValue} {run.unit}</span>
        <span className="speed-delta">{deltaLabel}</span>
      </div>

      <dl className="speed-bars">
        {([["Before", run.beforeValue], ["Now", run.afterValue]] as const).map(([label, value]) => (
          <div key={label} data-now={label === "Now"}>
            <dt>{label}</dt>
            <dd>
              <span className="speed-track" aria-hidden>
                <motion.span className="speed-fill" initial={{ width: 0 }} animate={{ width: share(value) }}
                  transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }} />
              </span>
              <span className="speed-bar-val">{value} {run.unit}</span>
            </dd>
          </div>
        ))}
      </dl>

      {trend.length >= 3 && <TrendSparkline values={trend} unit={run.unit} heading={Heading} />}

      <p className="speed-proof">
        {simulated ? "Simulated. " : run.noisy ? "Results vary a lot. Run it again to be sure. " : "Measured. "}{run.contextNote}
      </p>
    </div>
  );
};
