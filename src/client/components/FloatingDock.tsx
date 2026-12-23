import React from "react";
import { Pin, Settings } from "lucide-react";
import type { ControlState, ViewMode } from "../../shared/types";

interface FloatingDockProps {
  activeMode: ViewMode;
  availableModes: ViewMode[];
  control: ControlState;
  onAuto: () => void;
  onSelectMode: (mode: ViewMode) => void;
  onTogglePin: () => void;
  onOpenSettings: () => void;
}

export const FloatingDock: React.FC<FloatingDockProps> = ({
  activeMode,
  availableModes,
  control,
  onAuto,
  onSelectMode,
  onTogglePin,
  onOpenSettings,
}) => {
  const showData = availableModes.includes("data") || activeMode === "data";
  const showSpeed = availableModes.includes("speed") || activeMode === "speed";
  const autoActive = control.autoFollow && !control.pinned;
  const isManual = (mode: ViewMode) => !control.autoFollow && activeMode === mode;

  return (
    <nav className="sv-dock" aria-label="View controls">
      <button
        type="button"
        className={`dock-btn ${autoActive ? "active" : ""}`}
        aria-pressed={autoActive}
        title="Follow the agent (A)"
        onClick={onAuto}
      >
        Auto
      </button>

      <button
        type="button"
        className={`dock-btn ${isManual("blueprint") ? "active" : ""}`}
        aria-pressed={isManual("blueprint")}
        title="Blueprint (1)"
        onClick={() => onSelectMode("blueprint")}
      >
        Blueprint
      </button>

      <button
        type="button"
        className={`dock-btn ${isManual("preview") ? "active" : ""}`}
        aria-pressed={isManual("preview")}
        title="Live preview (2)"
        onClick={() => onSelectMode("preview")}
      >
        Live
      </button>

      {showData && (
        <button
          type="button"
          className={`dock-btn ${isManual("data") ? "active" : ""}`}
          aria-pressed={isManual("data")}
          title="Data model (3)"
          onClick={() => onSelectMode("data")}
        >
          Data
        </button>
      )}

      {showSpeed && (
        <button
          type="button"
          className={`dock-btn ${isManual("speed") ? "active" : ""}`}
          aria-pressed={isManual("speed")}
          title="Speed (4)"
          onClick={() => onSelectMode("speed")}
        >
          Speed
        </button>
      )}

      <span className="dock-sep" />

      <button
        type="button"
        className={`dock-btn pin-btn ${control.pinned ? "pinned" : ""}`}
        onClick={onTogglePin}
        aria-pressed={control.pinned}
        title={control.pinned ? "Unpin view (P)" : "Pin current view (P)"}
        aria-label={control.pinned ? "Unpin view" : "Pin current view"}
      >
        <Pin size={12} />
      </button>

      <button
        type="button"
        className="dock-btn pin-btn"
        onClick={onOpenSettings}
        title="Translator & sidebar settings (,)"
        aria-label="Translator & sidebar settings"
      >
        <Settings size={12} />
      </button>
    </nav>
  );
};
