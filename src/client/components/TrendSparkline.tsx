import React, { useId } from "react";

interface TrendSparklineProps {
  /** Oldest first; the last value is the latest run */
  values: number[];
  unit: string;
  tone: "good" | "warn" | "neutral";
}

const HEIGHT = 46;
const TOP = 7;
const BOTTOM = 38;
// Percent insets keep the latest dot fully inside the drawing at any width
const LEFT = 1;
const RIGHT = 97;

const TONE_COLOR = { good: "#34d399", warn: "#fbbf24", neutral: "#94a3b8" };

const round = (n: number) => Math.round(n * 100) / 100;

export const TrendSparkline: React.FC<TrendSparklineProps> = ({ values, unit, tone }) => {
  const gradientId = `trend-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const low = Math.min(...values);
  const high = Math.max(...values);
  const span = high - low;

  const points = values.map((value, i) => ({
    x: LEFT + ((RIGHT - LEFT) * i) / (values.length - 1),
    y: span === 0 ? (TOP + BOTTOM) / 2 : BOTTOM - ((value - low) / span) * (BOTTOM - TOP),
  }));
  const line = points.map((p) => `${round(p.x)},${round(p.y)}`).join(" ");
  const last = points[points.length - 1];
  const color = TONE_COLOR[tone];

  const range = span === 0 ? `Steady at ${low} ${unit}` : `Lowest ${low} · Highest ${high} ${unit}`;

  return (
    <div className="speed-trend">
      <div className="speed-trend-head">
        <span>Recent trend ({values.length} runs)</span>
        <span className="speed-trend-range">{range}</span>
      </div>
      <svg
        className="speed-trend-svg"
        width="100%"
        height={HEIGHT}
        role="img"
        aria-label={`Recent trend over ${values.length} runs, from ${values[0]} to ${values[values.length - 1]} ${unit}. ${range}.`}
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.22" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        {/* Only the line stretches with the sidebar; the dot below stays perfectly round */}
        <svg width="100%" height={HEIGHT} viewBox={`0 0 100 ${HEIGHT}`} preserveAspectRatio="none">
          <polygon
            points={`${round(points[0].x)},${HEIGHT} ${line} ${round(last.x)},${HEIGHT}`}
            fill={`url(#${gradientId})`}
          />
          <polyline
            points={line}
            fill="none"
            stroke={color}
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
        <circle cx={`${last.x}%`} cy={last.y} r="6.5" fill={color} opacity="0.2" />
        <circle cx={`${last.x}%`} cy={last.y} r="3.4" fill={color} stroke="#0f131a" strokeWidth="1.5" />
      </svg>
    </div>
  );
};
