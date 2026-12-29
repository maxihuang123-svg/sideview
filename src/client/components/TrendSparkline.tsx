import React from "react";

interface TrendSparklineProps {
  /** Oldest first; the last value is the latest run */
  values: number[];
  unit: string;
  heading: "h2" | "h3";
}

const HEIGHT = 46;
const TOP = 7;
const BOTTOM = 38;
// Percent insets keep the latest dot fully inside the drawing at any width
const LEFT = 1;
const RIGHT = 97;

const round = (n: number) => Math.round(n * 100) / 100;

export const TrendSparkline: React.FC<TrendSparklineProps> = ({ values, unit, heading: Heading }) => {
  const low = Math.min(...values);
  const high = Math.max(...values);
  const span = high - low;

  const points = values.map((value, i) => ({
    x: LEFT + ((RIGHT - LEFT) * i) / (values.length - 1),
    y: span === 0 ? (TOP + BOTTOM) / 2 : BOTTOM - ((value - low) / span) * (BOTTOM - TOP),
  }));
  const line = points.map((p) => `${round(p.x)},${round(p.y)}`).join(" ");
  const last = points[points.length - 1];

  const range = span === 0 ? `Steady at ${low} ${unit}` : `Lowest ${low}, highest ${high} ${unit}`;

  return (
    <div className="speed-trend">
      <div className="speed-trend-head">
        <Heading>Last {values.length} runs</Heading>
        <span className="speed-trend-range">{range}</span>
      </div>
      <svg
        className="speed-trend-svg"
        width="100%"
        height={HEIGHT}
        role="img"
        aria-label={`Recent trend over ${values.length} runs, from ${values[0]} to ${values[values.length - 1]} ${unit}. ${range}.`}
      >
        {/* Only the line stretches with the sidebar; the dot below stays perfectly round */}
        <svg width="100%" height={HEIGHT} viewBox={`0 0 100 ${HEIGHT}`} preserveAspectRatio="none">
          <polyline
            points={line}
            vectorEffect="non-scaling-stroke"
          />
        </svg>
        <circle cx={`${last.x}%`} cy={last.y} r="4" />
      </svg>
    </div>
  );
};
