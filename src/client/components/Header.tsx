import React, { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { History, Pencil, Settings, X } from "lucide-react";
import type { StoryMoment, ViewMode, VisualState } from "../../shared/types";
import { useTimeRefresh, When } from "./When";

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
  /** The view tabs. They sit beside the title on wide screens and below it in a sidebar. */
  children: React.ReactNode;
}

const Mark = () => (
  <svg className="sv-mark" viewBox="0 0 32 32" width={22} height={22} fill="none" aria-hidden>
    <rect x="2" y="6" width="28" height="21" rx="5" stroke="currentColor" strokeWidth="2.4" />
    <path d="M12 7v19m5-7 3-4 3 2 3-5" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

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
  children,
}) => {
  const [editingGoal, setEditingGoal] = useState(false);
  const [draft, setDraft] = useState("");
  const cancelled = useRef(false);
  const history = useRef<HTMLDivElement>(null);
  useTimeRefresh(milestonesOpen);
  const replaying = replayMomentId !== null;
  // Keep the project identifiable while the activity headline changes on every save.
  const title = state.demoStep ? "SoundShop" : replaying || state.agentContext.prompt ? state.headline : state.projectName;

  const saveGoal = () => {
    setEditingGoal(false);
    if (!cancelled.current) onSetGoal(draft.trim() || null);
    cancelled.current = true;
  };

  // The list closes like any menu when someone clicks elsewhere
  useEffect(() => {
    if (!milestonesOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!history.current?.contains(e.target as Node)) onMilestonesOpenChange(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [milestonesOpen, onMilestonesOpenChange]);

  const status = !connected ? "Reconnecting" : replaying ? "Looking back" : state.control.pinned ? "Pinned"
    : state.control.autoFollow ? "Following live" : "Your chosen view";
  const privacy = state.demoMode ? null
    : state.activityOnly ? "Actions only" : state.agentContextEnabled ? "Sessions on" : "Sessions off";

  return (
    <header className="sv-header">
      <div className="sv-title-group">
        <Mark />
        {editingGoal ? (
          <form className="sv-goal-form" onSubmit={(e) => { e.preventDefault(); saveGoal(); }}>
            <input
              className="sv-goal-input"
              autoFocus
              aria-label="Project goal"
              placeholder="What’s the goal?"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Escape") return;
                cancelled.current = true;
                setEditingGoal(false);
              }}
              onBlur={saveGoal}
            />
          </form>
        ) : (
          <button
            type="button"
            className="sv-title-btn"
            title={replaying || state.demoMode ? title : "Set a goal for this project"}
            disabled={replaying || state.demoMode}
            onClick={() => {
              cancelled.current = false;
              setDraft(state.control.manualGoal ?? "");
              setEditingGoal(true);
            }}
          >
            <span>{title}</span>
            {!replaying && !state.demoMode && <Pencil size={13} aria-hidden />}
          </button>
        )}
        <span className="sv-badge" role="status" title={status} data-state={!connected ? "offline" : replaying ? "replay" : "live"}>
          <span className="sr-only">{status}</span>
        </span>
        {state.demoMode && <span className="demo-tag">Simulated demo</span>}
      </div>

      {children}

      <div className="sv-header-actions" ref={history}>
        {state.moments.length > 0 && (
          <button
            type="button"
            className="icon-btn"
            title="Earlier moments"
            aria-label="Earlier moments"
            aria-expanded={milestonesOpen}
            onClick={() => onMilestonesOpenChange(!milestonesOpen)}
          >
            <History size={17} aria-hidden />
          </button>
        )}
        <button
          type="button"
          className="icon-btn privacy-status"
          title="Privacy & settings (,)"
          aria-label={privacy ? `${privacy}. Privacy & settings` : "Privacy & settings"}
          aria-haspopup="dialog"
          onClick={onOpenSettings}
        >
          <Settings size={17} aria-hidden />
          {privacy && <span>{privacy}</span>}
        </button>

        <AnimatePresence>
          {milestonesOpen && (
            <motion.div
              className="moments-popover"
              role="group"
              aria-label="Earlier moments"
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.16 }}
            >
              <div className="moments-head">
                <div>
                  <h2>Earlier moments</h2>
                  <p>Pick one to see how things looked then.</p>
                </div>
                <button type="button" className="icon-btn" aria-label="Close earlier moments"
                  onClick={() => onMilestonesOpenChange(false)}>
                  <X size={16} aria-hidden />
                </button>
              </div>
              <div className="moments-list">
                {state.moments.slice(0, 7).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className="moment-item"
                    data-kind={m.kind}
                    title={m.summary}
                    aria-current={m.id === replayMomentId || undefined}
                    onClick={() => {
                      if (m.snapshot) onReplay(m);
                      else onJumpMode(m.mode);
                      onMilestonesOpenChange(false);
                    }}
                  >
                    <span className="moment-text">{m.summary}</span>
                    <When className="moment-time" at={m.timestamp} />
                  </button>
                ))}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </header>
  );
};
