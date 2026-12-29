import React from "react";
import { motion } from "motion/react";
import { AlertTriangle, Check, Gauge } from "lucide-react";
import type { SpeedState } from "../../shared/types";
import { TrendSparkline } from "./TrendSparkline";

interface SpeedViewProps {
  speed: SpeedState;
  simulated?: boolean;
}

export const SpeedView: React.FC<SpeedViewProps> = ({ speed, simulated = false }) => {
  const run = speed.latest;

  if (!run) {
    return (
      <div className="empty-canvas">
        <div className="empty-ring">
          <Gauge size={20} />
        </div>
        <div className="empty-title">No speed comparison yet</div>
        <div className="empty-sub">
          {simulated ? "Select Compare speed on the last step to see five simulated timings."
            : "Save two benchmark results in the project to compare them here."}
        </div>
      </div>
    );
  }

  const maxVal = Math.max(run.beforeValue, run.afterValue, 0.001);
  const beforePct = Math.max(8, Math.round((run.beforeValue / maxVal) * 90));
  const afterPct = Math.max(8, Math.round((run.afterValue / maxVal) * 90));

  const heroClass = run.noisy ? "speed-hero noisy" : run.improved ? "speed-hero" : "speed-hero regressed";
  const deltaClass = run.noisy ? "speed-delta neutral" : run.improved ? "speed-delta good" : "speed-delta warn";

  const deltaLabel = run.noisy
    ? "Too noisy to confirm"
    : run.deltaPercent === 0 ? "Unchanged"
    : `${run.afterValue < run.beforeValue ? "↓" : "↑"} ${Math.abs(run.deltaPercent)}% ${run.afterValue < run.beforeValue ? "lower" : "higher"}`;

  const trend = (run.trend ?? []).filter(Number.isFinite);

  return (
    <div className="speed-container">
      <div className={heroClass}>
        <div className="speed-eyebrow">{run.name}</div>
        <div className="speed-num-row">
          <span className="speed-big">
            {run.afterValue} {run.unit}
          </span>
          <span className={deltaClass}>{deltaLabel}</span>
        </div>
      </div>

      <div className="speed-bars-card">
        <div>
          <div className="speed-bar-head">
            <span style={{ color: "#9ba5b7" }}>Before</span>
            <span className="speed-bar-val">
              {run.beforeValue} {run.unit}
            </span>
          </div>
          <div className="speed-track">
            <motion.div
              className="speed-fill before"
              initial={{ width: 0 }}
              animate={{ width: `${beforePct}%` }}
              transition={{ duration: 0.65, ease: [0.22, 1, 0.36, 1] }}
            />
          </div>
        </div>

        <div>
          <div className="speed-bar-head">
            <span style={{ color: "#9ba5b7" }}>Now</span>
            <span className="speed-bar-val after">
              {run.afterValue} {run.unit}
            </span>
          </div>
          <div className="speed-track">
            <motion.div
              className={`speed-fill after ${!run.improved && !run.noisy ? "warn" : ""}`}
              initial={{ width: 0 }}
              animate={{ width: `${afterPct}%` }}
              transition={{ duration: 0.72, ease: [0.22, 1, 0.36, 1] }}
            />
          </div>
        </div>
      </div>

      {trend.length >= 3 && (
        <TrendSparkline
          values={trend}
          unit={run.unit}
          tone={run.noisy ? "neutral" : run.improved ? "good" : "warn"}
        />
      )}

      <div className="speed-proof">
        <span>{run.contextNote}</span>
        <span
          style={{
            color: run.noisy ? "#fbbf24" : "#6ee7b7",
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            fontWeight: 500,
            flexShrink: 0,
          }}
        >
          {simulated ? <Gauge size={13} /> : run.noisy ? <AlertTriangle size={12} /> : <Check size={12} />}
          {simulated ? "Simulated" : run.noisy ? "High variance" : "Verified"}
        </span>
      </div>
    </div>
  );
};
