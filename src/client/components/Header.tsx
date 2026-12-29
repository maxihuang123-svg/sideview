import React, { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { History, RotateCw, ShieldCheck, X } from "lucide-react";
import type { StoryMoment, ViewMode, VisualState } from "../../shared/types";
import { formatRelative } from "../utils/relativeTime";

interface HeaderProps {
  state: VisualState;
  connected: boolean;
  onOpenSettings: () => void;
  onSetGoal: (goal: string | null) => void;
  onJumpMode: (mode: ViewMode) => void;
  milestonesOpen: boolean;
  onMilestonesOpenChange: (open: boolean) => void;
  replayMomentId: string | null;
  onReplay: (moment: StoryMoment) => void;
}

export const Header: React.FC<HeaderProps> = ({
  state,
  connected,
  onOpenSettings,
  onSetGoal,
  onJumpMode,
  milestonesOpen,
  onMilestonesOpenChange,
  replayMomentId,
  onReplay,
}) => {
  const [editingGoal, setEditingGoal] = useState(false);
  const replaying = replayMomentId !== null;
  const [draft, setDraft] = useState(state.control.manualGoal ?? "");

  const submitGoal = (e: React.FormEvent) => {
    e.preventDefault();
    setEditingGoal(false);
    onSetGoal(draft.trim() ? draft.trim() : null);
  };

  // The short label takes over in very narrow sidebars
  const badge = !connected
    ? { text: "Reconnecting", short: "Offline", className: "sv-badge offline" }
    : replaying
      ? { text: "Replay", short: "Replay", className: "sv-badge replay" }
      : state.control.pinned
        ? { text: "Pinned", short: "Pinned", className: "sv-badge pinned" }
        : state.control.autoFollow
          ? { text: "Auto-following", short: "Auto", className: "sv-badge" }
          : { text: "Manual view", short: "Manual", className: "sv-badge" };

  return (
    <header className="sv-header">
      {!state.demoMode && (
        <button type="button" className="privacy-status" data-enabled={state.agentContextEnabled}
          onClick={onOpenSettings} title="Privacy and settings">
          <ShieldCheck size={13} aria-hidden />
          {state.activityOnly ? "Actions only" : state.agentContextEnabled ? "Sessions on" : "Sessions off"}
          <span>·</span>
          {state.translator.mode === "rules" ? "Offline rules" : state.translator.mode}
        </button>
      )}
      <div className="sv-header-row">
        <div className="sv-title-group">
          <span className="sv-pulse" data-tone={state.tone} />
          {editingGoal ? (
            <form onSubmit={submitGoal} style={{ flex: 1 }}>
              <input
                className="sv-goal-input"
                autoFocus
                placeholder="What’s the goal? (Enter)"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={() => {
                  setEditingGoal(false);
                  onSetGoal(draft.trim() ? draft.trim() : null);
                }}
              />
            </form>
          ) : (
            <button
              type="button"
              className="sv-title-btn"
              title={replaying || state.demoMode ? state.headline : "Set a goal for this project"}
              disabled={replaying || state.demoMode}
              onClick={() => {
                setDraft(state.control.manualGoal ?? "");
                setEditingGoal(true);
              }}
            >
              {state.demoStep ? "SoundShop" : state.activityDemo ? state.projectName : state.headline}
            </button>
          )}
        </div>

        <div className="sv-header-actions">
          {state.moments.length > 0 && (
            <button
              type="button"
              className={`sv-icon-btn ${milestonesOpen ? "active" : ""}`}
              title="Recent story milestones"
              aria-label="Recent story milestones"
              aria-expanded={milestonesOpen}
              onClick={() => onMilestonesOpenChange(!milestonesOpen)}
            >
              <History size={13} />
            </button>
          )}

          <span className={badge.className} title={badge.text}>
            <span className="sv-badge-long">{badge.text}</span>
            <span className="sv-badge-short">{badge.short}</span>
          </span>
        </div>
      </div>

      <div className="sv-caption-row">
        <div className="sv-caption">
          <AnimatePresence mode="wait">
            <motion.div
              key={state.caption}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -3 }}
              transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            >
              {state.caption}
            </motion.div>
          </AnimatePresence>
        </div>

        {!replaying && state.git.isRepo && state.git.changedFiles > 0 && (
          <span className="sv-git-mini" title={`${state.git.changedFiles} uncommitted files`}>
            +{state.git.addedLines}
            {state.git.deletedLines > 0 ? ` / -${state.git.deletedLines}` : ""}
          </span>
        )}
      </div>

      <AnimatePresence initial={false}>
        {!replaying && state.retryHint && (
          <motion.div
            key="retry-hint"
            className="retry-hint-wrap"
            role="status"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
          >
            <span className="retry-hint" title={state.retryHint.message}>
              <RotateCw size={10} aria-hidden="true" />
              <span className="retry-hint-text">{state.retryHint.message}</span>
            </span>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {milestonesOpen && (
          <motion.div
            className="moments-popover"
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.18 }}
          >
            <div className="moments-head">
              <span>What happened so far</span>
              <button
                type="button"
                className="code-peek-close"
                onClick={() => onMilestonesOpenChange(false)}
                aria-label="Close milestones"
              >
                <X size={13} />
              </button>
            </div>
            <div className="moments-list">
              {state.moments.slice(0, 7).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className={`moment-item ${m.id === replayMomentId ? "current" : ""}`}
                  title={m.snapshot ? `Replay: ${m.summary}` : m.summary}
                  aria-current={m.id === replayMomentId || undefined}
                  onClick={() => {
                    if (m.snapshot) onReplay(m);
                    else onJumpMode(m.mode);
                    onMilestonesOpenChange(false);
                  }}
                >
                  <span className={`moment-dot ${m.kind}`} />
                  <span className="moment-text">{m.summary}</span>
                  <span className="moment-time">{formatRelative(m.timestamp)}</span>
                </button>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </header>
  );
};
