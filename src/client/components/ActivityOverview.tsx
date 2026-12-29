import React, { useState } from "react";
import {
  AppWindow, ArrowLeftRight, ChartLine, ChevronDown, CircleAlert, CircleCheck, Database, Eye, File, FileText, Film,
  Gauge, ListChecks, Palette, Presentation, Sheet, SlidersHorizontal, Workflow, type LucideIcon,
} from "lucide-react";
import type { ProjectActivity, VisualState } from "../../shared/types";
import { activityLines, agentRoster, changedFiles, openProblems } from "../utils/activity";
import type { ScreenCheck } from "../utils/plainOverview";
import { useTimeRefresh, When } from "./When";

const FILE_ICONS: Record<ProjectActivity["task"], LucideIcon> = {
  writing: FileText, graphics: Palette, media: Film, sheet: Sheet, presentation: Presentation, analysis: ChartLine,
  data: Database, screen: AppWindow, appearance: Palette, checks: ListChecks, requests: ArrowLeftRight,
  settings: SlidersHorizontal, work: Workflow, measurements: Gauge, files: File,
};

const MAX_CHANGES = 4;

/** Demo narration. Everything else on screen follows the same rules as a real project. */
export const activityStory = [
  "Two agents are setting up an open day. The visitor guide now asks people to reserve a seat.",
  "The studio has room for 30 people, up from 24. The agents need to prevent overbooking.",
  "Registration now checks how many seats are left before taking a booking.",
  "Codex found a problem. The app still accepts bookings when all 30 seats are taken.",
  "The new rule blocks a 31st booking. Codex ran the check again and it passed.",
];

export function WhereToLook({ check }: { check: ScreenCheck }) {
  return (
    <aside className="where-to-look attention-item" aria-label="Where to look">
      <Eye size={16} aria-hidden />
      <div>
        <strong>{check.possible ? "Possibly the " : "Check the "}{check.screen.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase())}</strong>
        <p>{check.reason}</p>
      </div>
    </aside>
  );
}

interface ActivityProps {
  state: VisualState;
  check: ScreenCheck | null;
  onSettings: () => void;
}

/** Answers three questions in order: what just happened, does it need me, who is doing what. */
export function ActivityOverview({ state, check, onSettings }: ActivityProps) {
  const [expanded, setExpanded] = useState(false);
  const actions = state.activityDemo?.actions ?? state.agentContext.activity ?? [];
  const agentsVisible = Boolean(state.activityDemo) || state.agentContextEnabled;

  const [latest, ...earlier] = activityLines(state);
  useTimeRefresh(Boolean(latest));
  const roster = agentRoster(actions);
  const open = openProblems(actions);
  // The headline already covers a problem that was reported last.
  const inHeadline = latest?.tone === "error" ? open.find((p) => p.timestamp === latest.timestamp) : undefined;
  const problems = open.filter((p) => p !== inHeadline);
  const headlineIsChange = latest?.kind === "change";
  const changes = changedFiles(headlineIsChange ? state.projectActivity.slice(1) : state.projectActivity).slice(0, MAX_CHANGES);
  const story = state.activityDemo && activityStory[state.activityDemo.step - 1];

  return (
    <aside className="work-feed story" aria-label="Activity overview">
      <div className="work-current" data-tone={latest?.tone ?? "normal"} aria-live="polite" aria-atomic="true">
        <div className="settle" key={latest ? latest.timestamp + latest.title : "waiting"}>
          <h1>{latest?.title ?? "Watching for changes"}</h1>
          {latest && (
            <div className="work-meta">
              {latest.tone === "error" ? <CircleAlert size={16} aria-hidden /> : latest.tone === "ok"
                ? <CircleCheck size={16} aria-hidden /> : null}
              {inHeadline && <strong>Needs you</strong>}
              <span className="work-source">{latest.from}</span>
              <When at={latest.timestamp} />
            </div>
          )}
          <p>{story ?? latest?.note ?? (agentsVisible
            ? "Recent agent actions and file changes will appear here."
            : "Save a document, adjust a design or edit your app. You’ll see a summary here.")}</p>
        </div>
      </div>

      {(problems.length > 0 || check) && (
        <section className="story-section needs-you">
          <h2>{problems.length ? "Needs you" : "Where to look"}</h2>
          {problems.map((problem) => (
            <div className="attention-item problem" key={problem.title}>
              <CircleAlert size={16} aria-hidden />
              <div>
                <strong>{problem.title}</strong>
                <p>{problem.note}</p>
              </div>
            </div>
          ))}
          {check && <WhereToLook check={story ? {
            ...check, reason: "Try booking a place when all 30 seats are taken.",
          } : check} />}
        </section>
      )}

      {(roster.length > 0 || !state.activityDemo) && (
        <section className="story-section">
          <h2>Agents</h2>
          {roster.length > 0 ? (
            <ul className="roster">
              {roster.map((agent) => (
                <li key={agent.name} data-tone={agent.tone}>
                  <strong>{agent.name}</strong>
                  <span>{agent.doing}</span>
                  <When at={agent.timestamp} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="quiet">
              {agentsVisible ? "No recent agent actions." : "Only saved changes are shown. Agent sessions are off."}{" "}
              <button type="button" className="text-btn" onClick={onSettings}>Privacy settings</button>
            </p>
          )}
        </section>
      )}

      {changes.length > 0 && (
        <section className="story-section">
          <h2>{headlineIsChange ? "Also changed" : "What changed"}</h2>
          <ul className="changes">
            {changes.map((file) => {
              const Icon = FILE_ICONS[file.task];
              return (
                <li key={file.task + file.name}>
                  <Icon size={16} aria-hidden />
                  <div>
                    <strong>{file.name}</strong>
                    <span>{file.detail}</span>
                  </div>
                  <When at={file.timestamp} />
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {earlier.length > 0 && (
        <section className="story-section work-past">
          <button type="button" className="work-expand" aria-expanded={expanded} aria-controls="work-history"
            onClick={() => setExpanded(!expanded)}>
            Earlier activity <span>{earlier.length}</span>
            <ChevronDown size={16} aria-hidden />
          </button>
          {expanded && (
            <ol id="work-history" className="work-history" aria-label="Earlier activity">
              {earlier.map((line, i) => (
                <li key={line.timestamp + "-" + i} data-tone={line.tone}>
                  <div>
                    <strong>{line.title}</strong>
                    <span>{line.from}</span>
                  </div>
                  <When at={line.timestamp} />
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
    </aside>
  );
}
