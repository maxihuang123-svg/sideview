import type { Activity, AgentActivity, AgentTask, ProjectActivity, VisualState } from "../../shared/types";

export interface ActivityLine {
  from: string;
  title: string;
  note: string;
  tone: "normal" | "ok" | "error";
  kind: "change" | "action";
  timestamp: number;
}

// Active title, confirmed title and the plain-language purpose of a request.
const tasks: Record<AgentTask, [string, string, string]> = {
  inspect: ["Looking through files", "Looked through files", "read a file"],
  explore: ["Finding relevant files", "Searched for files", "search the project"],
  plan: ["Planning the next steps", "Updated the plan", "plan the next steps"],
  research: ["Looking up information", "Looked up information", "look up information"],
  edit: ["Preparing a change", "Finished an edit", "edit a file"],
  check: ["Starting a check", "The check finished cleanly", "check the work"],
  build: ["Putting the project together", "Finished building the project", "build the project"],
  preview: ["Trying the app", "Tried the app", "try the app"],
  review: ["Reviewing changes", "Reviewed changes", "review recent changes"],
  delegate: ["Sharing the work", "Handed off a task", "get help from another agent"],
  setup: ["Setting up the project", "Finished a setup step", "set up the project"],
  run: ["Starting a task", "A task finished", "run a command"],
};

function provider(entry: AgentActivity): string {
  return entry.source === "codex" ? "Codex" : "Claude Code";
}

const RECENT = 10 * 60_000;

export interface AgentStatus {
  name: string;
  doing: string;
  tone: ActivityLine["tone"];
  timestamp: number;
}

/** The latest known step of each provider. Several sessions can share a provider.
 * The log only establishes requests and their outcomes, never ownership of a save.
 */
export function agentRoster(actions: AgentActivity[] = [], now = Date.now()): AgentStatus[] {
  const newest = [...actions].sort((a, b) => b.timestamp - a.timestamp || Number(isResult(b)) - Number(isResult(a)));
  return [...new Set(newest.map((a) => a.source))].map((source) => {
    const last = newest.find((a) => a.source === source)!;
    const [, finished, purpose] = tasks[last.task];
    let doing = describeRequest(last, now);
    if (last.result === "error") {
      doing = last.task === "check" ? "Found a problem during a check" : "Reported a problem trying to " + purpose;
    } else if (last.result === "ok") {
      doing = last.task === "check" ? "Checked the work without errors"
        : last.task === "run" ? "Finished a command" : finished;
    }
    return {
      name: provider(last), doing, timestamp: last.timestamp,
      tone: last.result === "error" ? "error" : last.result === "ok" ? "ok" : "normal",
    };
  });
}

export interface OpenProblem {
  title: string;
  note: string;
  timestamp: number;
}

/** Failed checks and builds without a clean run since. Agents work through other
 * failed steps on their own, so those stay in the activity and don't ask for anyone.
 */
export function openProblems(actions: AgentActivity[] = []): OpenProblem[] {
  const results = actions.filter(isResult).sort((a, b) => b.timestamp - a.timestamp);
  const latest = results.filter((entry, i) =>
    (entry.task === "check" || entry.task === "build")
    && results.findIndex((other) => other.source === entry.source && other.task === entry.task) === i);
  return latest.filter((entry) => entry.result === "error").map((entry) => ({
    title: provider(entry) + (entry.task === "check" ? "’s check reported a problem" : "’s build reported a problem"),
    note: entry.task === "check" ? "No clean check has been reported since." : "No successful build has been reported since.",
    timestamp: entry.timestamp,
  }));
}

function describeRequest(entry: AgentActivity, now: number): string {
  const [request, , purpose] = tasks[entry.task];
  return now - entry.timestamp < RECENT ? request : "Last asked to " + purpose;
}

function describeAgent(entry: AgentActivity, now: number): ActivityLine {
  const [, done] = tasks[entry.task];
  const from = provider(entry);
  const timestamp = entry.timestamp;
  if (entry.result === "error") {
    return { from, timestamp, kind: "action", tone: "error", title: entry.task === "check" ? "A check needs attention" : "A step reported a problem",
      note: entry.task === "check" ? from + " reported a problem during a check." : "The tool reported an error during this step." };
  }
  if (entry.result === "ok") {
    return { from, timestamp, kind: "action", tone: "ok", title: done, note: entry.task === "check"
      ? "The agent reported no error for this run. Other parts may still need testing."
      : "The tool finished without reporting an error." };
  }
  const note = entry.task === "run" ? "The purpose of this command is unclear. No result reported."
    : entry.task === "edit" ? "The agent asked to edit a file. Watch for a save to see what changed."
    : "The agent requested this step. No result reported yet.";
  return { from, timestamp, kind: "action", title: describeRequest(entry, now), tone: "normal", note };
}

const fileTypes: Record<ProjectActivity["task"], [string, string]> = {
  writing: ["Document", "a document"],
  graphics: ["Design", "an image or design"],
  sheet: ["Spreadsheet", "a spreadsheet"],
  media: ["Media", "an audio or video file"],
  presentation: ["Presentation", "a presentation"],
  analysis: ["Analysis", "an analysis notebook"],
  screen: ["On screen", "a screen"],
  appearance: ["Design", "the app’s appearance"],
  data: ["Data structure", "how information is organized"],
  checks: ["Test files", "the project’s checks"],
  settings: ["Setup", "project settings"],
  requests: ["Behind the scenes", "how requests are handled"],
  work: ["Behind the scenes", "how the project works"],
  measurements: ["Measurements", "performance measurements"],
  files: ["Project file", "a project file"],
};

function describeFile(entry: ProjectActivity): ActivityLine {
  const [label, fallback] = fileTypes[entry.task];
  const verb = entry.change === "added" ? "Added" : entry.change === "updated" ? "Updated" : "Removed";
  const topic = entry.subject;
  let subject = topic ? "“" + topic + "”" : fallback;
  if (topic) {
    if (entry.task === "checks") subject = "checks for “" + topic + "”";
    if (entry.task === "work" && /^Check .+/.test(topic)) subject = "the " + topic.slice(6) + " check";
    if (entry.task === "screen") subject = "the “" + topic + "” screen";
    if (entry.task === "appearance") subject = "the look of “" + topic + "”";
    if (entry.task === "requests") subject = "the way “" + topic + "” requests are handled";
  }
  return {
    from: label, title: verb + " " + subject, timestamp: entry.timestamp, kind: "change", tone: "normal",
    note: entry.task === "checks" ? "The checks themselves changed. A test run is a separate step."
      : entry.task === "data" ? "The structure changed. This doesn’t tell us whether any records changed."
      : entry.task === "appearance" || entry.task === "screen" ? "The part of the app people see has changed."
      : entry.change === "removed" ? "This file is no longer in the watched folder."
      : "Saved in this project. A file change alone can’t identify who made it.",
  };
}

export interface ChangedFile {
  name: string;
  detail: string;
  task: ProjectActivity["task"];
  timestamp: number;
}

/** What changed, by name. The kind of file comes second. */
export function changedFiles(entries: ProjectActivity[]): ChangedFile[] {
  return entries.map(({ subject, task, change, timestamp }) => ({
    name: subject || fileTypes[task][0],
    detail: subject ? fileTypes[task][0] + ", " + change : change[0].toUpperCase() + change.slice(1),
    task, timestamp,
  }));
}

export function activityLines(
  state: Pick<VisualState, "projectActivity" | "agentContext" | "activityDemo">, now = Date.now()
): ActivityLine[] {
  const actions = state.activityDemo?.actions ?? state.agentContext.activity ?? [];
  const entries: Activity[] = [...state.projectActivity, ...actions];
  // An outcome at the same time as a save is the most useful final signal.
  entries.sort((a, b) => b.timestamp - a.timestamp || Number(isResult(b)) - Number(isResult(a)));
  const lines = entries.slice(0, 12).map((entry) => entry.source === "project" ? describeFile(entry) : describeAgent(entry, now));
  if (lines.length > 1) {
    const earlier = entries.slice(1).filter((entry) => entries[0].timestamp - entry.timestamp < RECENT);
    const context = connectRecentWork(entries[0], earlier);
    if (context) lines[0].note = context;
  }
  return lines;
}

/** Relate a few recent signals without assigning an edit to a particular agent,
 * promising a check covered a particular file, or assuming the whole job is done.
 */
function connectRecentWork(latest: Activity, earlier: Activity[]): string | null {
  if (!earlier.length) return null;
  const saves = earlier.filter((item): item is ProjectActivity => item.source === "project" && Boolean(item.subject));
  const actions = earlier.filter((item): item is AgentActivity => item.source !== "project");
  const previous = saves[0];
  if (latest.source !== "project") {
    if (latest.task !== "check") return null;
    const agent = provider(latest);
    if (latest.result === "ok" && actions.some((item) =>
      item.task === "check" && item.source === latest.source && item.result === "error")) {
      return "An earlier check reported a problem. " + agent + " reported no error on this run.";
    }
    if (!previous) return null;
    const context = "The most recent file change was “" + previous.subject + "”.";
    return (latest.result === "error" ? agent + " reported an error. "
      : latest.result === "ok" ? "The command returned without an error. " : "No result yet. ") + context;
  }
  if (latest.task === "checks" || latest.task === "data") return null;
  const action = actions.find((entry) => entry.result !== "error");
  if (action) {
    const agent = provider(action);
    if (action.task === "inspect") return "Before this save, " + agent + " asked to open a file.";
    if (action.task === "explore") return "Before this save, " + agent + " asked to search the project.";
    if (action.task === "edit") return agent + " asked to edit a file just before this save.";
  }
  return null;
}

function isResult(entry: Activity): entry is AgentActivity {
  return entry.source !== "project" && entry.result !== "requested";
}
