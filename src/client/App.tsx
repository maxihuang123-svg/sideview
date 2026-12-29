import React, { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { ControlCommand, StoryMoment, ViewMode, VisualState } from "../shared/types";
import { useCompanionState } from "./hooks/useCompanionState";
import { ActivityOverview, activityStory, WhereToLook } from "./components/ActivityOverview";
import { DemoControls } from "./components/DemoControls";
import { DemoGuide } from "./components/DemoGuide";
import { InformationOverview } from "./components/InformationOverview";
import { plainState, scenes, screenToCheck } from "./utils/plainOverview";
import { Header } from "./components/Header";
import { ReplayBar } from "./components/ReplayBar";
import { BlueprintView } from "./components/BlueprintView";
import { LivePreviewView } from "./components/LivePreviewView";
import { DataView } from "./components/DataView";
import { SpeedView } from "./components/SpeedView";
import { SettingsSheet } from "./components/SettingsSheet";
import { StageHead } from "./components/StageHead";
import { ViewTabs } from "./components/ViewTabs";

const MODE_KEYS: Record<string, ViewMode> = {
  "1": "blueprint",
  "2": "preview",
  "3": "data",
  "4": "speed",
};

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || target.closest("input, textarea, select") !== null)
  );
}

export const App: React.FC = () => {
  const { state, connected, sendControl, updateTranslator, triggerDemo, captureSnapshot } =
    useCompanionState();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [milestonesOpen, setMilestonesOpen] = useState(false);
  // Hold the moment itself: live updates may push it out of state.moments while it is being viewed
  const [replayMoment, setReplayMoment] = useState<StoryMoment | null>(null);
  const [peekResetCount, setPeekResetCount] = useState(0);
  const peekOpenRef = useRef(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!state?.agentContextEnabled) {
      setReplayMoment(null);
      setMilestonesOpen(false);
    }
  }, [state?.agentContextEnabled]);

  const replayMomentId: string | null = replayMoment?.id ?? null;
  const snapshot = replayMoment?.snapshot ?? null;

  // Moments that can be replayed, newest first
  const replayable = (state?.moments ?? []).filter((m) => m.snapshot);
  const replayIndex = replayable.findIndex((m) => m.id === replayMomentId);
  const older = replayIndex >= 0 ? replayable[replayIndex + 1] : undefined;
  const newer = replayIndex >= 0 ? replayable[replayIndex - 1] : replayable[replayable.length - 1];

  // Each step of a simulation starts with its headline
  const demoIndex = state?.demoStep?.index ?? state?.activityDemo?.step;
  useEffect(() => {
    const body = bodyRef.current;
    for (const el of [body, body?.querySelector(".story")]) el?.scrollTo({ top: 0 });
  }, [demoIndex]);

  const handlePeekChange = useCallback((open: boolean) => {
    peekOpenRef.current = open;
  }, []);

  // Tabs and shortcuts always act on the live view, so they leave replay first
  const controlLive = useCallback(
    (cmd: ControlCommand) => {
      setReplayMoment(null);
      void sendControl(cmd);
    },
    [sendControl]
  );

  const availableModes = state?.availableModes;

  useEffect(() => {
    if (!availableModes) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingTarget(e.target)) return;

      if (e.key === "Escape") {
        // Close whichever layer is on top; replay is the bottom one
        if (settingsOpen) setSettingsOpen(false);
        else if (milestonesOpen) setMilestonesOpen(false);
        else if (peekOpenRef.current) setPeekResetCount((n) => n + 1);
        else setReplayMoment(null);
        return;
      }

      if (e.key === ",") {
        setSettingsOpen((open) => !open);
        return;
      }
      if (settingsOpen) return;

      const mode = MODE_KEYS[e.key];
      if (mode) {
        const optional = mode === "data" || mode === "speed";
        if (!optional || availableModes.includes(mode)) controlLive({ action: "set_mode", mode });
        return;
      }

      const key = e.key.toLowerCase();
      if (key === "a") controlLive({ action: "set_auto" });
      else if (key === "p") controlLive({ action: "toggle_pin" });
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [availableModes, settingsOpen, milestonesOpen, controlLive]);

  if (!state) {
    return (
      <div className="app-shell" data-mode="blueprint">
        <div className="empty-canvas" role="status">
          <div className="empty-title">Connecting to Sideview…</div>
          <p className="empty-sub">If this takes a while, check that Sideview is still running in your terminal.</p>
        </div>
      </div>
    );
  }

  const current: VisualState = snapshot
    ? {
        ...state,
        headline: snapshot.headline,
        caption: snapshot.caption,
        tone: snapshot.tone,
        activeMode: snapshot.mode,
        blueprint: snapshot.blueprint,
        dataModel: snapshot.dataModel,
        speed: snapshot.speed,
      }
    : state;
  const plain = state.control.autoFollow;
  const view = plain ? plainState(current, snapshot?.demoIndex ?? state.demoStep?.index) : current;

  // Overview tells the story beside the view it follows. Every other tab is just that view.
  const { activityDemo, demoStep } = state;
  const showActivity = plain && !snapshot && !demoStep;
  const onlyActivity = showActivity && view.activeMode === "blueprint" && view.blueprint.nodes.length === 0;
  const check = plain && !demoStep ? screenToCheck(view.blueprint) : null;
  const activity = showActivity
    ? <ActivityOverview state={state} check={check} onSettings={() => setSettingsOpen(true)} /> : null;
  const story = demoStep && plain && !snapshot ? <DemoGuide step={demoStep} /> : onlyActivity ? null : activity;
  const advanceDemo = async (action: "next" | "restart") => {
    setReplayMoment(null);
    setMilestonesOpen(false);
    setPeekResetCount((n) => n + 1);
    return triggerDemo(action);
  };

  return (
    <div className="app-shell" data-mode={view.activeMode} data-plain={plain} data-layout={story ? "split" : "single"}>
      <Header
        state={view}
        onOpenSettings={() => setSettingsOpen(true)}
        connected={connected}
        onSetGoal={(goal) => void sendControl({ action: "set_goal", goal })}
        onJumpMode={(mode) => controlLive({ action: "set_mode", mode })}
        milestonesOpen={milestonesOpen}
        onMilestonesOpenChange={setMilestonesOpen}
        replayMomentId={replayMomentId}
        onReplay={setReplayMoment}
      >
        <ViewTabs
          activeMode={view.activeMode}
          availableModes={state.availableModes}
          control={snapshot ? { ...state.control, autoFollow: false } : state.control}
          onAuto={() => controlLive({ action: "set_auto" })}
          onSelectMode={(mode) => controlLive({ action: "set_mode", mode })}
          onTogglePin={() => controlLive({ action: "toggle_pin" })}
        />
      </Header>

      {!connected && (
        <p className="connection-note" role="alert">Connection lost. Trying again. What you see may be out of date.</p>
      )}
      {replayMoment && (
        <ReplayBar
          timestamp={replayMoment.timestamp}
          onOlder={older ? () => setReplayMoment(older) : null}
          onNewer={newer ? () => setReplayMoment(newer) : null}
          onExit={() => setReplayMoment(null)}
        />
      )}

      <div className="sv-body" ref={bodyRef}>
        {story}
        {demoStep && (
          <DemoControls step={demoStep.index} total={scenes.length} next={scenes[demoStep.index - 1].next}
            nextLabel={"Next demo step: " + scenes[demoStep.index - 1].next}
            note={story ? undefined : scenes[demoStep.index - 1].title} onAdvance={advanceDemo} />
        )}
        {activityDemo && (
          <DemoControls step={activityDemo.step} total={activityDemo.total} next="Next update"
            note={story ? undefined : activityStory[activityDemo.step - 1]} onAdvance={advanceDemo} />
        )}

        <main className="sv-stage">
          {!onlyActivity && <StageHead state={view} replaying={snapshot !== null} leads={!story} />}
          {check && !activity && <WhereToLook check={check} />}
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={view.activeMode}
              className="sv-view-wrap"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16, ease: "easeOut" }}
            >
              {onlyActivity && activity}
              {!onlyActivity && view.activeMode === "blueprint" && (
                <BlueprintView
                  key={plain ? "overview" : "details"}
                  blueprint={view.blueprint}
                  plain={plain}
                  onSetScope={
                    snapshot
                      ? undefined
                      : (scope) => void sendControl({ action: "set_blueprint_scope", blueprintScope: scope })
                  }
                  resetSelectionKey={`${replayMomentId ?? "live"}:${peekResetCount}`}
                  onPeekChange={handlePeekChange}
                  replaying={snapshot !== null}
                />
              )}
              {view.activeMode === "preview" && (
                <LivePreviewView
                  preview={view.preview}
                  demo={state.demoMode}
                  onSelectRoute={(route) => void sendControl({ action: "set_route", route })}
                  onSetPreviewUrl={(previewUrl) =>
                    sendControl({ action: "set_preview_url", previewUrl })
                  }
                  onCaptureSnapshot={state.cacheEnabled ? captureSnapshot : undefined}
                  replaying={snapshot !== null}
                />
              )}
              {view.activeMode === "data" && (plain ? (
                <InformationOverview model={view.dataModel} demo={view.demoMode} heading={story ? "h3" : "h2"}
                  onDetails={() => controlLive({ action: "set_mode", mode: "data" })} />
              ) : <DataView dataModel={view.dataModel} />)}
              {view.activeMode === "speed" && (
                <SpeedView speed={view.speed} simulated={state.demoMode} heading={story ? "h3" : "h2"} />
              )}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>

      {settingsOpen && (
        <SettingsSheet
          contextEnabled={state.agentContextEnabled}
          activityOnly={state.activityOnly}
          contextSource={state.agentContext.source}
          onDisableContext={() => sendControl({ action: "disable_agent_context" })}
          demo={state.demoMode}
          cacheEnabled={state.cacheEnabled}
          gitEnabled={state.gitEnabled}
          tracesEnabled={state.tracesEnabled}
          translator={state.translator}
          preview={state.preview}
          onClose={() => setSettingsOpen(false)}
          onSaveTranslator={updateTranslator}
          onSetPreviewUrl={(previewUrl) =>
            sendControl({ action: "set_preview_url", previewUrl })
          }
        />
      )}
    </div>
  );
};
