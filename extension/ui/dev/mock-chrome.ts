// A fake `chrome` for looking at the popup and the meetings page in an ordinary browser tab, one scenario per URL:
// popup.html?s=recording | english | paused | manual | lobby | lobby-off | idle | idle-off | offline | offline-call | offline-paused
//   | offline-live (recording, the popup finds the service down before the tab reports it)
//   | reload | loading | empty | lobby-default (nothing chosen; the service's default is English)
//   capture problems: unhealthy (others unheard) | no-audio | no-page | no-page-lobby | disk-full-call | lost
//   disk: disk-low (no call) | disk-low-call | disk-full (no call); &disk=low|critical runs any scenario on that disk
//   the service's own notes, with any scenario: &warn=stt-missing | stt-rejected | store-error | ai-paused | ai-error
//     | ai-long (a 400-character message, cut to its first sentence) | ai-longest (one without an early full stop, cut at
//     a word) | update | reload (the worker gave up reloading itself); an AI note's "Check now" takes 1.5 s, finds the
//     provider still paused the first time and working the second
//     | language (a default call language the extension does not list); &os=linux hides the macOS Login Items hint;
//     | update-ready (a newer release: the version becomes an update button; &upd=fail fails it while preparing);
//     &ext=<version> gives the extension another version than the service's 0.9.0 (the version's tooltip names both)
// meetings.html?s=list | empty | offline | slow  (+ #<id> to open a call; &del=busy|offline|fail refuses a delete). Notes: Catch-up with Owen has them, Team daily's
//   are being prepared, Partner sync's are updating; &notes=ready|pending|updating|off|failed|none sets every call's;
//   &notes=arriving: the processing call (bcd-ijkl-nop) turns ready after 10 s; every call's notes are missing for the
//   first 20 s (the service has not stored the call yet), then being prepared, then there after 40 s, without a reload. &warn=ai-paused shows why notes wait. Mock data only; never shipped.
// Design review has two recordings: #group-first or #group-later opens the meeting. Split, merge, rename, delete,
// copy and download work locally. &notes=unwritten|failed|off shows the whole-meeting notes states; requesting notes
// completes after 1.5 s. &group=failed|empty shows partial or empty transcripts. &changed=delete|rename|notes|group
// splits the meeting before the first matching action, requiring a fresh confirmation. &legacy=1 omits group fields.

import type { CallNotes, CallSummary, CaptureHealth, NotesState, ServiceStatus, TabState, Transcript } from "../shared";
import { rejoinLabel, type MembershipGuard } from "../../src/shared";
import { offset } from "../shared";
import { notesMarkdown } from "../notes";

const params = new URLSearchParams(location.search);
const s = params.get("s") ?? "recording";
const now = Date.now();
const min = 60_000;
const today = (hh: number, mm: number) => { const d = new Date(); d.setHours(hh, mm, 0, 0); return d.getTime(); };
const yesterday = (hh: number, mm: number) => today(hh, mm) - 24 * 3600_000;

const calls: CallSummary[] = [
  { id: "mud1a2b3-rec001", part: 1, title: "Sales team weekly", code: "rst-uvwx-yza", startedAt: now - 12 * min - 48_000, endedAt: null, durationMs: 12 * min + 48_000, status: "recording", participants: ["Maya Brennan", "Theo Walsh", "Owen Castillo", "Priya Raman"], turns: 0 },
  { id: "mud19f0c-proc02", part: 1, title: "bcd-ijkl-nop", code: "bcd-ijkl-nop", startedAt: today(20, 2), endedAt: today(20, 8), durationMs: 6 * min, status: "processing", participants: ["Anna Test", "Boris Test"], turns: 0 },
  { id: "mud0x4ll-ready3", part: 1, title: "Partner sync with Northwind", code: "cde-jklm-opq", startedAt: today(18, 0), endedAt: today(18, 35), durationMs: 35 * min, status: "ready", participants: ["Nadia Kerr", "Emily Carter"], turns: 12, language: "en" },
  { id: "mud0z7yy-ready1", part: 1, title: "Catch-up with Owen", code: "abc-hjkl-mnp", startedAt: today(16, 30), endedAt: today(17, 28), durationMs: 58 * min, status: "ready", participants: ["Nadia Kerr", "Owen Castillo", "Maya Brennan"], turns: 14 },
  { id: "mud0p1qq-ready2", part: 1, title: "Team daily", code: "efg-lmnp-qrs", startedAt: today(11, 0), endedAt: today(11, 24), durationMs: 24 * min, status: "ready", participants: ["Nadia Kerr", "Priya Raman"], turns: 22 },
  { id: "muczz1aa-retry1", part: 1, title: "Website review", code: "fgh-mnpq-rst", startedAt: yesterday(14, 0), endedAt: yesterday(14, 45), durationMs: 45 * min, status: "retrying", participants: ["Nadia Kerr", "Felix Hartmann"], turns: 0, nextAttemptAt: now + 38 * min, error: "4 STT request(s) failed: HTTP 503: Service Unavailable" },
  { id: "muczy2bb-fail01", part: 1, title: "Leads sync", code: "ghj-npqr-stu", startedAt: yesterday(11, 30), endedAt: yesterday(12, 1), durationMs: 31 * min, status: "failed", participants: ["Nadia Kerr"], turns: 0, error: "SttIncomplete: 3 pieces failed after 7 attempts" },
  { id: "muczx3cc-empty1", part: 1, title: "hjk-pqrs-tuv", code: "hjk-pqrs-tuv", startedAt: yesterday(9, 55), endedAt: yesterday(10, 1), durationMs: 6 * min, status: "empty", participants: [], turns: 0 },
];

const LINES: [string, string][] = [
  ["Nadia Kerr", "Let's start with the sales report. September revenue is up twelve percent on August."],
  ["Owen Castillo", "Great result."],
  ["Owen Castillo", "Which channels brought in the most new customers?"], // one person speaking on: shown as one block
  ["Maya Brennan", "Most of the growth came from ads and referrals. I suggest we raise the marketing budget for October."],
  ["Nadia Kerr", "Agreed. Let's set aside extra budget and look at the results in two weeks."],
  ["Owen Castillo", "I'll update the report and send the numbers to the team by the end of the day."],
  ["Speaker 1", "Do we have referrals broken down by city? I'd like to see where we're growing fastest."],
  ["Maya Brennan", "We do, I'll send it as a separate table. Chicago and Denver are ahead, Portland is lagging for now."],
  ["Nadia Kerr", "Then let's have a separate call about Portland on Thursday and bring in the regional team."],
];
const transcript: Transcript = {
  title: "Catch-up with Owen",
  meetingDate: new Date(today(16, 30)).toISOString(),
  duration: 58,
  meetingLink: "https://meet.google.com/abc-hjkl-mnp",
  participants: [{ name: "Nadia Kerr", email: null }, { name: "Owen Castillo", email: null }, { name: "Maya Brennan", email: null }],
  speakers: [],
  turns: LINES.map(([speakerName, text], index) => ({ index, text, speakerId: 0, speakerName, startTime: 14 + index * 37, endTime: 40 + index * 37 }))
    // One message typed into the chat, to show its badge.
    .flatMap((turn) => turn.index === 3
      ? [turn, { index: 3, text: "https://example.com/q3-report", speakerId: 0, speakerName: "Owen Castillo", startTime: turn.endTime, endTime: turn.endTime, stream: "chat", via: "chat" }]
      : [turn])
    .map((turn, index) => ({ ...turn, index })),
  gaps: [{ channel: "source-3", startTime: 200, endTime: 221, reason: "stt_failed" }],
};

const isoDay = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const owenNotes: CallNotes = {
  short_summary: "Revenue grew twelve percent in September, mostly from ads and referrals. The team agreed to raise the October marketing budget and look at the results in two weeks. Owen sends the updated report today; Maya shares referrals by city.",
  overview: [
    "- **Sales report**: September revenue is up 12% on August.",
    "- **Growth channels**: ads and referrals brought in most of the new customers.",
    "- **Marketing budget**: extra budget for October, results reviewed in two weeks.",
    "- **Regional growth**: Chicago and Denver lead, Portland is lagging.",
  ].join("\n"),
  action_items: [
    { owner: "Owen Castillo", task: "Update the sales report and send the numbers to the team", due: isoDay(now) },
    { owner: "Maya Brennan", task: "Share referrals broken down by city as a separate table", due: null },
    { owner: "unassigned", task: "Set up a call about Portland with the regional team", due: isoDay(now + 3 * 86_400_000) },
  ],
  decisions: ["Raise the marketing budget for October.", "Review the results of the extra budget in two weeks."],
  open_questions: ["Why is Portland growing slower than the other cities?"],
  keywords: ["sales report", "marketing budget", "referrals", "Portland"],
};
const partnerNotes: CallNotes = {
  short_summary: "Northwind confirmed the pilot for November and asked for a shared dashboard before the kickoff.",
  overview: "- **Pilot**: starts in November with two regional teams.\n- **Reporting**: Northwind wants a shared dashboard.",
  action_items: [{ owner: "Nadia Kerr", task: "Send the dashboard mockup to Emily", due: isoDay(now + 7 * 86_400_000) }],
  decisions: ["Start the pilot in November."],
  open_questions: [],
  keywords: ["pilot", "dashboard"],
};
const notesOverride = params.get("notes");
const firstGuard: MembershipGuard = { count: 1, digest: "b".repeat(64) };
const laterGuard: MembershipGuard = { count: 1, digest: "c".repeat(64) };
const groupGuard: MembershipGuard = { count: 2, digest: "a".repeat(64) };
const groupFirst: CallSummary = {
  id: "group-first", part: 1, title: "Design review", code: "abc-defg-hij", startedAt: now - 5 * 3600_000,
  endedAt: now - 5 * 3600_000 + 10 * min, durationMs: 10 * min, status: "ready", participants: ["Anna Test", "Boris Test"],
  turns: 2, language: "en", guard: firstGuard,
};
const groupLater: CallSummary = {
  ...groupFirst, id: "group-later", title: "Design review rejoin", startedAt: groupFirst.startedAt + 12 * min,
  endedAt: groupFirst.startedAt + 27 * min, durationMs: 15 * min, guard: laterGuard,
  mergePrevious: groupFirst.id, mergePreviousGuard: firstGuard,
};
const groupBreak = { at: 12 * 60, gap: 2 * 60 };
const groupNotes: CallNotes = {
  short_summary: "Anna and Boris reviewed the navigation before the break and agreed on the next steps after rejoining.",
  overview: "- **Navigation**: keep the meeting list visible.\n- **Next steps**: test the revised layout.",
  action_items: [{ owner: "Anna Test", task: "Share the revised layout with Boris", due: null }],
  decisions: ["Keep the meeting list visible."], open_questions: [], keywords: ["navigation", "layout"],
};
let groupNotesState = (notesOverride ?? "ready") as NotesState;
let notesRequestedAt: number | null = null;
const legacy = params.get("legacy") === "1";
const groupedSummary = (): CallSummary => ({
  ...groupFirst, endedAt: groupLater.endedAt, durationMs: 25 * min, turns: 4,
  parts: [groupFirst.id, groupLater.id], guard: groupGuard,
  ...(params.get("group") === "failed" ? { status: "failed", error: "One recording couldn't be transcribed." }
    : params.get("group") === "empty" ? { status: "empty", turns: 0 } : {}),
});
if (legacy) {
  calls.splice(2, 0, ...[groupFirst, groupLater].map(({ guard, mergePrevious, mergePreviousGuard, ...recording }) => recording));
} else calls.splice(2, 0, groupedSummary());

function groupTranscript(summary: CallSummary): Transcript {
  const second = summary.id === groupLater.id;
  const turns = [
    { index: 0, text: second ? "Let's continue with the revised layout." : "Let's review the navigation.", speakerId: 0, speakerName: "Anna Test", startTime: 14, endTime: 25 },
    { index: 1, text: second ? "Please send me the revised layout." : "Keep the meeting list visible.", speakerId: 1, speakerName: "Boris Test", startTime: 60, endTime: 70 },
  ];
  if (summary.parts) turns.push(...groupTranscript(groupLater).turns.map(t => ({ ...t, index: t.index + 2, startTime: t.startTime + groupBreak.at, endTime: t.endTime + groupBreak.at })));
  return {
    title: summary.title, language: "en", meetingDate: new Date(summary.startedAt).toISOString(), duration: (summary.durationMs ?? 0) / min,
    meetingLink: "https://meet.google.com/abc-defg-hij", participants: summary.participants.map(name => ({ name, email: null })),
    speakers: [{ id: 0, name: "Anna Test" }, { id: 1, name: "Boris Test" }], turns,
  };
}

function splitPreview(): void {
  const at = calls.findIndex(c => c.id === groupFirst.id && c.parts);
  if (at >= 0) calls.splice(at, 1, { ...groupFirst }, { ...groupLater });
}

function notesFor(id: string): { notesState?: NotesState; notes?: CallNotes | null; dbId?: string } {
  const dbId = `meet:${id}`;
  if (notesOverride === "none") return {};
  if (id === groupFirst.id && calls.find(c => c.id === id)?.parts) {
    if (notesRequestedAt !== null && Date.now() - notesRequestedAt >= 1500) groupNotesState = "ready";
    return { notesState: groupNotesState, notes: groupNotesState === "ready" || groupNotesState === "updating" ? groupNotes : null };
  }
  if (notesOverride === "arriving") {
    const age = Date.now() - now;
    return age < 20_000 ? {} : age < 40_000 ? { dbId, notesState: "pending", notes: null } : { dbId, notesState: "ready", notes: owenNotes };
  }
  if (notesOverride !== null) return { dbId, notesState: notesOverride as NotesState, notes: notesOverride === "ready" || notesOverride === "updating" ? owenNotes : null };
  if (id === "mud0z7yy-ready1") return { dbId, notesState: "ready", notes: owenNotes };
  if (id === "mud0p1qq-ready2") return { dbId, notesState: "pending", notes: null };
  if (id === "mud0x4ll-ready3") return { dbId, notesState: "updating", notes: partnerNotes };
  return {};
}

const healthy: CaptureHealth = { problem: null, since: null, lost: 0 };
const trouble = (problem: CaptureHealth["problem"], ago: number, lost = 0): CaptureHealth => ({ problem, since: now - ago, lost });
const team = [{ name: "Maya Brennan", present: true }, { name: "Theo Walsh", present: true }, { name: "Owen Castillo", present: true }, { name: "Priya Raman", present: true }];
const inCall = (health: CaptureHealth, extra: Partial<TabState> = {}): TabState => ({
  phase: "in_call", code: "rst-uvwx-yza", title: "Sales team weekly", language: "ru", joinedAt: now - 13 * min, recording: true, recordingSince: now - 12 * min - 48_000,
  participants: team, autoCapture: true, service: "ok", health, ...extra,
});

const tabStates: Record<string, TabState | null | "none"> = {
  recording: inCall(healthy),
  english: inCall(healthy, { title: "Partner sync with Northwind", language: "en" }),
  paused: { phase: "in_call", code: "rst-uvwx-yza", title: "Sales team weekly", joinedAt: now - 13 * min, recording: false, recordingSince: null, participants: [{ name: "Maya Brennan", present: true }, { name: "Theo Walsh", present: true }], autoCapture: true, service: "ok", health: healthy },
  "offline-paused": { phase: "in_call", code: "rst-uvwx-yza", title: "Sales team weekly", joinedAt: now - 13 * min, recording: false, recordingSince: null, participants: [{ name: "Maya Brennan", present: true }], autoCapture: true, service: "ok", health: healthy },
  manual: { phase: "in_call", code: "rst-uvwx-yza", title: null, joinedAt: now - 2 * min, recording: false, recordingSince: null, participants: [{ name: "Owen Castillo", present: true }], autoCapture: false, service: "ok", health: healthy },
  lobby: { phase: "lobby", code: "rst-uvwx-yza", title: null, joinedAt: null, recording: true, recordingSince: null, participants: [], autoCapture: true, service: "ok", health: healthy },
  "lobby-off": { phase: "lobby", code: "rst-uvwx-yza", title: null, joinedAt: null, recording: false, recordingSince: null, participants: [], autoCapture: false, service: "ok", health: healthy },
  "offline-live": inCall(healthy),
  "offline-call": inCall(trouble("service_down", 40_000), { joinedAt: now - 5 * min, recordingSince: now - 5 * min, participants: [], service: "failing" }),
  unhealthy: inCall(trouble("remote_silent", 45_000)),
  "no-audio": inCall(trouble("no_audio", 3 * min)),
  "no-page": inCall(trouble("no_page", 2 * min), { title: null, joinedAt: now - 2 * min, recordingSince: now - 2 * min, participants: [{ name: "Owen Castillo", present: true }] }),
  "no-page-lobby": { phase: "lobby", code: "rst-uvwx-yza", title: null, joinedAt: null, recording: true, recordingSince: null, participants: [], autoCapture: true, service: "ok", health: trouble("no_page", 25_000) },
  "disk-full-call": inCall(trouble("disk_full", 90_000), { service: "failing" }),
  lost: inCall({ problem: null, since: null, lost: 57 }),
  "disk-low-call": inCall(healthy),
  // A relay that knew only the old default: the popup shows the service's own.
  "lobby-default": { phase: "lobby", code: "rst-uvwx-yza", title: null, language: "ru", languageChosen: false, joinedAt: null, recording: true, recordingSince: null, participants: [], autoCapture: true, service: "ok", health: healthy },
  reload: null,
};

// What the service reports about itself: the disk scenarios run it low (5 GB) or critical (1 GB); &warn adds the
// newer services' parts in a state that needs the user.
const diskState = params.get("disk") === "critical" || s.startsWith("disk-full") ? "critical" : params.get("disk") === "low" || s.startsWith("disk-low") ? "low" : "ok";
const warn = params.get("warn");
const LONG_MESSAGE = "Claude Code refused the request because the organization's usage policy blocks the configured model for this account. " +
  "Ask an administrator to allow the model, choose another one with meet-assistant config set claude_model, or switch AI notes to Codex with " +
  "meet-assistant config set llm_provider codex. Summaries wait in the queue meanwhile and nothing is lost; they resume on their own once it works.";
const LONGEST_MESSAGE = "Claude Code refused the request because the organization's usage policy blocks the configured model for this account and " +
  "for every other model the account may use, so ask an administrator to allow one, or switch AI notes to Codex with meet-assistant config set " +
  "llm_provider codex, and summaries wait in the queue meanwhile with nothing lost, and they resume on their own once it works again later";
const serviceStatus: ServiceStatus = {
  disk: { free: diskState === "critical" ? 0.8e9 : diskState === "low" ? 3.2e9 : 182.6e9, total: 494.4e9, state: diskState },
  apiKey: warn !== "stt-missing",
  finishing: { current: null, queued: 0 },
  ...(!legacy && { meetingGuards: 1 as const, mergeGapMinutes: 20 }),
  version: "0.9.0",
  language: warn === "language" ? "de" : s === "lobby-default" ? "en" : "ru",
  stt: { provider: "deepinfra", key: warn === "stt-missing" ? "missing" : warn === "stt-rejected" ? "rejected" : "ok" },
  ai: warn === "ai-paused"
    ? { provider: "claude", identity: "nadia@northwind.example (Max)", state: "paused", message: "Claude Code isn't signed in. Run claude in a terminal and sign in", retryAt: now + 42 * min }
    : warn === "ai-error"
      ? { provider: "codex", state: "error", message: "Codex is out of date: update it with npm install -g @openai/codex." }
      : warn === "ai-long" || warn === "ai-longest"
        ? { provider: "claude", state: "paused", message: warn === "ai-long" ? LONG_MESSAGE : LONGEST_MESSAGE, retryAt: now + 50 * 3600_000 }
        : { provider: "claude", state: "ok" },
  store: warn === "store-error" ? { state: "error", error: "SQLITE_CORRUPT: database disk image is malformed" } : { state: "ok" },
  update: warn === "update" ? { current: "0.9.0", available: "0.10.0", state: "needs_manual" }
    : warn === "update-ready" ? { current: "0.9.0", available: "0.9.1", state: "available", selfUpdate: true }
      : { current: "0.9.0", state: "up_to_date" },
};
if (notesOverride === "off") serviceStatus.ai = { provider: "none", state: "off", message: "AI notes are turned off in settings." };
// &warn=update-ready: a newer release is out; asking for it walks through the steps the service reports (checking,
// preparing, waiting for a call to end, restarting), a few seconds each; &upd=fail makes the preparing step fail.
let updateAskedAt: number | null = null;
function updateStatus(): ServiceStatus["update"] {
  const update = serviceStatus.update;
  if (updateAskedAt === null || update === undefined) return update;
  const t = Date.now() - updateAskedAt;
  const step = t < 2500 ? { step: "checking" as const }
    : t < 6000 ? { step: "preparing" as const, version: "0.9.1" }
      : params.get("upd") === "fail" ? { step: "failed" as const, version: "0.9.1", error: "selftest failed: the release could not open a copy of the database" }
        : t < 12_000 ? { step: "waiting" as const, version: "0.9.1", reason: "a call is recorded" }
          : { step: "activating" as const, version: "0.9.1" };
  return { ...update, installing: step };
}

// "Check now" on an AI note: still paused the first time, working the second (the user signed in meanwhile).
let aiChecks = 0;
function checkAi(): ServiceStatus["ai"] {
  if (++aiChecks >= 2) serviceStatus.ai = { provider: "claude", identity: "nadia@northwind.example (Max)", state: "ok" };
  return serviceStatus.ai;
}

let auto = s !== "idle-off" && s !== "manual" && s !== "lobby-off";
const delay = <T>(v: T, ms = 180) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const offline = s.startsWith("offline");
let changedOnce = false;

(globalThis as unknown as { chrome: unknown }).chrome = {
  runtime: {
    id: "mock",
    getURL: (p: string) => `/${p}`,
    getManifest: () => ({ version: params.get("ext") ?? "0.9.0" }),
    async getPlatformInfo() { return { os: params.get("os") ?? "mac", arch: "arm64", nacl_arch: "arm" }; },
    async sendMessage(m: { ui: string; id?: string; title?: string; guard?: MembershipGuard; previousGuard?: MembershipGuard; action?: string; previousId?: string }) {
      if (m.ui === "service") {
        return delay({ ok: true, data: { state: offline ? "offline" : "ok", build: "mock", status: offline ? null : { ...serviceStatus, update: updateStatus() }, stuckReload: warn === "reload" } });
      }
      if (offline) return delay({ ok: false, error: "offline" });
      if (m.ui === "ai.resume") return delay({ ok: true, data: { ok: true, ai: checkAi() } }, 1500);
      if (m.ui === "update") {
        updateAskedAt = Date.now();
        return delay({ ok: true, data: { state: "started", step: "checking" } });
      }
      if (m.ui === "calls") {
        if (s === "loading") return new Promise(() => undefined);
        if (s === "empty") return delay({ ok: true, data: [] });
        if (notesOverride === "arriving" && Date.now() - now > 10_000) Object.assign(calls[1]!, { status: "ready", turns: LINES.length });
        return delay({ ok: true, data: structuredClone(calls) }, s === "slow" ? 1500 : 180); // fresh objects, as from JSON
      }
      if (m.ui === "call") {
        const summary = calls.find((c) => c.id === m.id || c.parts?.includes(m.id ?? ""));
        if (!summary) return delay({ ok: false, error: "not_found" });
        if (summary.id === groupFirst.id || summary.id === groupLater.id) {
          return delay({ ok: true, data: { summary: structuredClone(summary), transcript: summary.status === "empty" ? null : groupTranscript(summary),
            ...(summary.parts && { breaks: [groupBreak] }), ...notesFor(summary.id) } });
        }
        const ready = summary.status === "ready";
        const spoken = { ...transcript, title: summary.title, language: summary.language ?? "ru" };
        return delay({ ok: true, data: { summary, transcript: ready ? spoken : null, ...(ready ? notesFor(summary.id) : {}) } }, s === "slow" ? 1500 : 250);
      }
      if (m.ui === "markdown") {
        const summary = calls.find(c => c.id === m.id || c.parts?.includes(m.id ?? ""));
        if (summary?.id === groupFirst.id || summary?.id === groupLater.id) {
          const t = groupTranscript(summary);
          const marks = summary.parts ? [{ at: groupBreak.at, text: `[${offset(groupBreak.at)}] ${rejoinLabel(groupBreak.gap)}` }] : [];
          const rows = [...marks, ...t.turns.map(turn => ({ at: turn.startTime, text: `[${offset(turn.startTime)}] ${turn.speakerName}: ${turn.text}` }))].sort((a, b) => a.at - b.at);
          const notes = notesFor(summary.id);
          return delay({ ok: true, data: `# ${summary.title}\n\n${notes.notesState === "ready" && notes.notes ? notesMarkdown(notes.notes) + "\n" : ""}${rows.map(row => row.text).join("\n\n")}\n` });
        }
        return delay({ ok: true, data: `# ${transcript.title}\n\n- Date: ${transcript.meetingDate}\n\n${LINES.map(([who, text], i) => `[00:${String(14 + i).padStart(2, "0")}] ${who}: ${text}`).join("\n")}\n` });
      }
      const target = calls.find(c => c.id === m.id || c.parts?.includes(m.id ?? ""));
      if (!changedOnce && params.get("changed") === m.ui && target?.parts) {
        changedOnce = true;
        splitPreview();
        return delay({ ok: false, error: "changed" });
      }
      if (m.guard && (m.guard.count !== target?.guard?.count || m.guard.digest !== target.guard.digest)) return delay({ ok: false, error: "changed" });
      if (m.ui === "group") {
        if (m.action === "split" && target?.parts) {
          splitPreview();
          return delay({ ok: true, data: { id: groupLater.id } });
        }
        const previous = calls.find(c => c.id === m.previousId);
        if (m.action === "merge" && target?.id === groupLater.id && previous?.id === groupFirst.id && m.previousGuard?.digest === previous.guard?.digest) {
          const at = calls.indexOf(previous);
          calls.splice(at, 2, { ...groupedSummary(), title: previous.title });
          return delay({ ok: true, data: { id: groupFirst.id } });
        }
        return delay({ ok: false, error: "changed" });
      }
      if (m.ui === "notes" && target?.parts) {
        groupNotesState = "pending";
        notesRequestedAt = Date.now();
        return delay({ ok: true, data: { ok: true } });
      }
      if (m.ui === "delete") {
        // &del=busy|offline|fail answers a delete as the service would when it cannot.
        const refusal = params.get("del");
        if (refusal === "busy" || refusal === "offline") return delay({ ok: false, error: refusal }, 600);
        if (refusal === "fail") return delay({ ok: false, error: "failed" }, 600);
        const at = calls.findIndex((x) => x.id === m.id);
        if (at < 0) return delay({ ok: false, error: "not_found" });
        calls.splice(at, 1);
        return delay({ ok: true, data: { removed: [m.id] } }, 600);
      }
      if (m.ui === "rename") {
        const c = calls.find((x) => x.id === m.id)!;
        c.title = m.title!;
        return delay({ ok: true, data: c });
      }
      return { ok: false, error: "bad_request" };
    },
  },
  tabs: {
    async query() {
      const st = tabStates[s];
      return st === undefined || st === "none" ? [{ id: 1, url: "https://example.com/" }] : [{ id: 7, url: "https://meet.google.com/rst-uvwx-yza" }];
    },
    async sendMessage(_id: number, m: { ui: string; on?: boolean; title?: string; language?: string }) {
      const st = tabStates[s];
      if (st === null || st === undefined || st === "none") throw new Error("Could not establish connection");
      if (m.ui === "tab.record") { st.recording = m.on!; st.recordingSince = m.on ? Date.now() : null; }
      if (m.ui === "tab.title") st.title = m.title!;
      if (m.ui === "tab.language") st.language = m.language!;
      return delay(structuredClone(st), 120);
    },
    async create({ url }: { url: string }) { location.href = url; },
    async reload() { location.reload(); },
  },
  storage: {
    local: {
      async get() { return { autoCapture: auto }; },
      async set(v: { autoCapture?: boolean }) { if (typeof v.autoCapture === "boolean") auto = v.autoCapture; },
    },
  },
};
