import type { Activity, AgentActivity, AgentTask, ProjectActivity, VisualState } from "../../shared/types";

export interface ActivityLine {
  from: string;
  title: string;
  note: string;
  tone: "normal" | "ok" | "error";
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

/** Give each provider a line, even when a burst of saves has filled the timeline.
 * The log only establishes requests and their outcomes, never ownership of a save.
 */
export function agentBrief(actions: AgentActivity[] = [], now = Date.now()): string[] {
  const recent = actions.filter((a) => now - a.timestamp < 10 * 60_000);
  if (recent.length < 2) return [];
  const sources = new Set(recent.map((a) => a.source));
  const lines: string[] = [];
  for (const source of sources) {
    // The observer returns newest first. Several sessions can share a provider.
    const [last, before] = recent.filter((a) => a.source === source);
    const name = provider(last);
    const [, finished, purpose] = tasks[last.task];
    if (sources.size === 1 && before?.task === last.task && before.result === last.result) continue;
    if (last.result === "error") {
      lines.push(name + " reported a problem while trying to " + purpose + ".");
    } else if (last.result === "ok") {
      const outcome = last.task === "check" ? "reported a clean check" : last.task === "run" ? "finished a command"
        : finished[0].toLowerCase() + finished.slice(1);
      lines.push(name + " " + outcome + ".");
    } else if (sources.size === 1 && before?.result === "requested" && before.task !== last.task) {
      lines.push(name + " asked to " + tasks[before.task][2] + ", then to " + purpose + ".");
    } else {
      lines.push(name + " asked to " + purpose + ".");
    }
  }
  return lines;
}

function describeAgent(entry: AgentActivity): ActivityLine {
  const [request, done] = tasks[entry.task];
  const from = provider(entry);
  const timestamp = entry.timestamp;
  if (entry.result === "error") {
    return { from, timestamp, tone: "error", title: entry.task === "check" ? "A check needs attention" : "A step reported a problem",
      note: entry.task === "check" ? from + " reported a problem during a check." : "The tool reported an error during this step." };
  }
  if (entry.result === "ok") {
    return { from, timestamp, tone: "ok", title: done, note: entry.task === "check"
      ? "The agent reported no error for this run. Other parts may still need testing."
      : "The tool finished without reporting an error." };
  }
  const note = entry.task === "run" ? "The purpose of this command is unclear. No result reported."
    : entry.task === "edit" ? "The agent asked to edit a file. Watch for a save to see what changed."
    : "The agent requested this step. No result reported yet.";
  return { from, timestamp, title: request, tone: "normal", note };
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
    from: label, title: verb + " " + subject, timestamp: entry.timestamp, tone: "normal",
    note: entry.task === "checks" ? "The checks themselves changed. A test run is a separate step."
      : entry.task === "data" ? "The structure changed. This doesn’t tell us whether any records changed."
      : entry.task === "appearance" || entry.task === "screen" ? "The part of the app people see has changed."
      : entry.change === "removed" ? "This file is no longer in the watched folder."
      : "Saved in this project. A file change alone can’t identify who made it.",
  };
}

export function activityLines(state: Pick<VisualState, "projectActivity" | "agentContext" | "activityDemo">): ActivityLine[] {
  const actions = state.activityDemo?.actions ?? state.agentContext.activity ?? [];
  const entries: Activity[] = [...state.projectActivity, ...actions];
  // An outcome at the same time as a save is the most useful final signal.
  entries.sort((a, b) => b.timestamp - a.timestamp || Number(isResult(b)) - Number(isResult(a)));
  const lines = entries.slice(0, 12).map((entry) => entry.source === "project" ? describeFile(entry) : describeAgent(entry));
  if (lines.length > 1) {
    const earlier = entries.slice(1).filter((entry) => entries[0].timestamp - entry.timestamp < 10 * 60_000);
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
  const other = [...new Set(saves.map((item) => item.subject))].filter((name) => name !== latest.subject);
  if (other.length) {
    const names = other.slice(0, 2).map((name) => "“" + name + "”").join(" and ");
    return names + " also changed recently.";
  }
  const action = actions.find((entry) => entry.result !== "error");
  if (action) {
    const agent = provider(action);
    if (action.task === "inspect") return "Before this save, " + agent + " asked to open a file.";
    if (action.task === "explore") return "Before this save, " + agent + " asked to search the project.";
    if (action.task === "edit") return "This save followed an edit request from " + agent + ".";
  }
  return null;
}

function isResult(entry: Activity): boolean {
  return entry.source !== "project" && entry.result !== "requested";
}
