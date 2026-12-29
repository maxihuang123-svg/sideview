import React from "react";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { useTimeRefresh, When } from "./When";

interface ReplayBarProps {
  timestamp: number;
  onOlder: (() => void) | null;
  onNewer: (() => void) | null;
  onExit: () => void;
}

export const ReplayBar: React.FC<ReplayBarProps> = ({ timestamp, onOlder, onNewer, onExit }) => {
  useTimeRefresh(true);
  return (
    <div className="replay-bar" role="region" aria-label="Looking back">
      <span className="replay-when">Looking back <When at={timestamp} /></span>
      <button type="button" className="icon-btn" title="Earlier moment" aria-label="Earlier moment"
        disabled={!onOlder} onClick={() => onOlder?.()}>
        <ArrowLeft size={16} aria-hidden />
      </button>
      <button type="button" className="icon-btn" title="Later moment" aria-label="Later moment"
        disabled={!onNewer} onClick={() => onNewer?.()}>
        <ArrowRight size={16} aria-hidden />
      </button>
      <button type="button" className="btn replay-exit" title="Back to live (Esc)" onClick={onExit}>Back to live</button>
    </div>
  );
};
