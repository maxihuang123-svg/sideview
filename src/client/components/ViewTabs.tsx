import React from "react";
import { motion } from "motion/react";
import { Pin } from "lucide-react";
import type { ControlState, ViewMode } from "../../shared/types";

interface ViewTabsProps {
  activeMode: ViewMode;
  availableModes: ViewMode[];
  control: ControlState;
  onAuto: () => void;
  onSelectMode: (mode: ViewMode) => void;
  onTogglePin: () => void;
}

const VIEWS: Array<{ mode: ViewMode; label: string; hint: string; optional?: boolean }> = [
  { mode: "blueprint", label: "Map", hint: "How the parts connect (1)" },
  { mode: "preview", label: "Preview", hint: "The running app (2)" },
  { mode: "data", label: "Data", hint: "What the app stores (3)", optional: true },
  { mode: "speed", label: "Speed", hint: "Measured results (4)", optional: true },
];

export const ViewTabs: React.FC<ViewTabsProps> = ({
  activeMode, availableModes, control, onAuto, onSelectMode, onTogglePin,
}) => {
  const tab = (label: string, hint: string, active: boolean, onClick: () => void) => (
    <button key={label} type="button" className="tab" aria-pressed={active} title={hint} onClick={onClick}>
      {label}
      {active && (
        <motion.span className="tab-line" layoutId="tab-line" aria-hidden
          transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }} />
      )}
    </button>
  );

  return (
    <nav className="sv-tabs" aria-label="Views">
      {tab("Overview", "Follow the latest work (A)", control.autoFollow, onAuto)}
      {VIEWS.filter((view) => !view.optional || availableModes.includes(view.mode) || activeMode === view.mode)
        .map((view) => tab(view.label, view.hint, !control.autoFollow && activeMode === view.mode, () => onSelectMode(view.mode)))}
      <button type="button" className="icon-btn pin-btn" aria-pressed={control.pinned} onClick={onTogglePin}
        title={control.pinned ? "Unpin this view (P)" : "Stay on this view (P)"}
        aria-label={control.pinned ? "Unpin this view" : "Stay on this view"}>
        <Pin size={15} fill={control.pinned ? "currentColor" : "none"} aria-hidden />
      </button>
    </nav>
  );
};
