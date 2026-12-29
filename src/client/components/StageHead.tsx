import React from "react";
import { RotateCw } from "lucide-react";
import type { ViewMode, VisualState } from "../../shared/types";

const TITLES: Record<ViewMode, string> = {
  blueprint: "How it fits together",
  preview: "App preview",
  data: "What the app remembers",
  speed: "How fast it is",
};

interface StageHeadProps {
  state: VisualState;
  replaying: boolean;
  /** Without a story beside it, the view's own title leads the page. */
  leads: boolean;
}

/** Says what the current view shows. The caption follows the latest work. */
export function StageHead({ state, replaying, leads }: StageHeadProps) {
  const Title = leads ? "h1" : "h2";
  const { git, retryHint } = state;
  return (
    <div className="stage-head">
      <Title>{TITLES[state.activeMode]}</Title>
      <p className="sv-caption settle" key={state.caption}>{state.caption}</p>
      {!replaying && retryHint && (
        <p className="stage-note" role="status">
          <RotateCw size={14} aria-hidden />{retryHint.message}
        </p>
      )}
      {!replaying && git.isRepo && git.changedFiles > 0 && (
        <p className="stage-note">
          {git.changedFiles} uncommitted {git.changedFiles === 1 ? "file" : "files"}, {git.addedLines} lines added
          {git.deletedLines > 0 && `, ${git.deletedLines} removed`}
        </p>
      )}
    </div>
  );
}
