import React, { useEffect, useState } from "react";
import { motion } from "motion/react";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { formatRelative } from "../utils/relativeTime";

interface ReplayBarProps {
  timestamp: number;
  onOlder: (() => void) | null;
  onNewer: (() => void) | null;
  onExit: () => void;
}

export const ReplayBar: React.FC<ReplayBarProps> = ({ timestamp, onOlder, onNewer, onExit }) => {
  // Keep "2m ago" honest even when no live update arrives
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setTick((n) => n + 1), 10_000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <motion.div
      className="replay-bar"
      role="region"
      aria-label="Story replay"
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: "auto" }}
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
    >
      <div className="replay-bar-inner">
        <span className="replay-when">Viewing {formatRelative(timestamp)}</span>
        <button
          type="button"
          className="replay-step"
          title="Earlier moment"
          aria-label="Earlier moment"
          disabled={!onOlder}
          onClick={() => onOlder?.()}
        >
          <ArrowLeft size={12} />
        </button>
        <button
          type="button"
          className="replay-step"
          title="Later moment"
          aria-label="Later moment"
          disabled={!onNewer}
          onClick={() => onNewer?.()}
        >
          <ArrowRight size={12} />
        </button>
        <button type="button" className="replay-exit" title="Back to Live (Esc)" onClick={onExit}>
          Back to Live
        </button>
      </div>
    </motion.div>
  );
};
