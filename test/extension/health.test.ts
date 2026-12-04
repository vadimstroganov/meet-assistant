// Capture health rules (extension/src/health.ts) on a fake clock: each problem, the order they are reported in, and
// the cases that must not raise one.
import { expect, test } from "bun:test";
import { HealthTracker, SEVERITY, type HealthContext, type Speaker } from "../../extension/src/health";
import type { StreamKind } from "../../extension/src/shared";

const START = 1_800_000_000_000;

function setup(names: Record<string, Speaker> = {}) {
  let now = START;
  const tracker = new HealthTracker(() => now);
  const ctx: HealthContext = { helloGaveUp: false, inCall: false, joinedAt: 0, recording: true, recordingFrom: START, speaker: (d) => names[d] ?? "unknown" };
  return {
    tracker,
    ctx,
    get now() { return now; },
    advance(ms: number) { now += ms; },
    join() { ctx.inCall = true; ctx.joinedAt = now; },
    // A 2 s batch that has just ended, voiced or silent throughout.
    batch(kind: StreamKind, voiced: boolean, endedAgo = 0) {
      tracker.batch(kind, now - endedAgo - 2000, 32_000, 16_000, Array.from({ length: 20 }, () => (voiced ? 0.02 : 0)));
    },
    captions(device: string, count = 1) {
      tracker.captions(Array.from({ length: count }, (_, i) => ({ s: "meet", d: device, u: i, v: 1, x: "…", t: now })));
    },
    problem() { return tracker.state(ctx).problem; },
  };
}

// Batches for every stream every 2 s, for `ms`.
function stream(h: ReturnType<typeof setup>, ms: number, voiced: { self?: boolean; remote?: boolean } = {}) {
  for (let t = 0; t < ms; t += 2000) {
    h.advance(2000);
    h.batch("self", voiced.self ?? false);
    h.batch("mix", voiced.remote ?? false);
  }
}

test("a connected page realm with audio flowing is healthy, in the lobby and in the call", () => {
  const h = setup();
  h.tracker.pageConnected();
  expect(h.tracker.state(h.ctx)).toEqual({ problem: null, since: null, lost: 0 });
  h.join();
  stream(h, 60_000, { self: true, remote: true });
  expect(h.problem()).toBeNull();
});

test("no_audio: in a recorded call and nothing arrives for more than 15 s", () => {
  const h = setup();
  h.advance(1000);
  h.tracker.pageConnected();
  h.join();
  const joined = h.now;
  h.advance(15_000);
  expect(h.problem()).toBeNull();
  h.advance(1000);
  expect(h.tracker.state(h.ctx)).toEqual({ problem: "no_audio", since: joined, lost: 0 });
  h.batch("mix", false); // silence counts: audio is arriving
  expect(h.problem()).toBeNull();
});

test("no_audio: a replayed old batch (an extension update, an outage) is not live audio", () => {
  const h = setup();
  h.tracker.pageConnected();
  h.join();
  h.advance(16_000);
  h.batch("mix", true, 40_000);
  expect(h.problem()).toBe("no_audio");
  h.batch("mix", true, 25_000); // ended within 30 s: live, if late
  expect(h.problem()).toBeNull();
});

test("no_page: the page realm never connected, 10 s into a call or once the relay gave up", () => {
  const h = setup();
  h.advance(3000);
  h.join();
  const joined = h.now;
  h.advance(10_000);
  expect(h.problem()).toBeNull();
  h.advance(1000);
  expect(h.tracker.state(h.ctx)).toMatchObject({ problem: "no_page", since: joined });

  const lobby = setup();
  lobby.advance(21_000);
  expect(lobby.problem()).toBeNull();
  lobby.ctx.helloGaveUp = true;
  expect(lobby.tracker.state(lobby.ctx)).toMatchObject({ problem: "no_page", since: START });
});

test("remote_silent: others' captions for 30 s while none of their audio is voiced; one voiced window clears it", () => {
  const h = setup({ "spaces/s/devices/2": "remote" });
  h.tracker.pageConnected();
  h.join();
  for (let i = 0; i < 16; i++) {
    h.advance(2000);
    h.batch("self", false);
    h.batch("mix", false);
    h.captions("spaces/s/devices/2");
  }
  expect(h.problem()).toBe("remote_silent");
  expect(h.tracker.state(h.ctx).since).toBe(h.ctx.joinedAt);
  h.batch("source", true);
  expect(h.problem()).toBeNull();
});

test("remote_silent needs three captions in the last 20 s, settled for 3 s", () => {
  const h = setup({ d2: "remote" });
  h.tracker.pageConnected();
  h.join();
  stream(h, 32_000);
  h.captions("d2", 2);
  h.advance(4000);
  h.batch("mix", false);
  expect(h.problem()).toBeNull();
  h.captions("d2");
  h.advance(2000);
  h.batch("mix", false);
  expect(h.problem()).toBeNull(); // the third caption is still settling
  h.advance(1500);
  expect(h.problem()).toBe("remote_silent");
  h.advance(21_000);
  h.batch("mix", false);
  h.batch("self", false);
  expect(h.problem()).toBeNull(); // they stopped talking: nothing to miss
});

test("the user's own captions never count, and an unnamed device counts only while the user is silent", () => {
  const own = setup({ d1: "self" });
  own.tracker.pageConnected();
  own.join();
  for (let i = 0; i < 20; i++) {
    own.advance(2000);
    own.batch("self", true);
    own.batch("mix", false);
    own.captions("d1", 3);
  }
  expect(own.problem()).toBeNull();

  const talking = setup();
  talking.tracker.pageConnected();
  talking.join();
  for (let i = 0; i < 20; i++) {
    talking.advance(2000);
    talking.batch("self", true); // the user speaks, an unnamed device captions: most likely the user
    talking.batch("mix", false);
    talking.captions("d9", 3);
  }
  expect(talking.problem()).toBeNull();

  const listening = setup();
  listening.tracker.pageConnected();
  listening.join();
  for (let i = 0; i < 20; i++) {
    listening.advance(2000);
    listening.batch("self", false);
    listening.batch("mix", false);
    listening.captions("d9", 3);
  }
  expect(listening.problem()).toBe("remote_silent");
});

test("service_down after 10 s of failed deliveries, disk_full when the service said so, cleared by a success", () => {
  const h = setup();
  h.tracker.pageConnected();
  h.join();
  h.tracker.delivery(false, "offline");
  const failing = h.now;
  stream(h, 10_000);
  expect(h.problem()).toBeNull();
  h.advance(1000);
  h.batch("mix", false);
  expect(h.tracker.state(h.ctx)).toMatchObject({ problem: "service_down", since: failing });
  h.tracker.delivery(false, "disk_full");
  expect(h.tracker.state(h.ctx)).toMatchObject({ problem: "disk_full", since: failing });
  h.tracker.delivery(true);
  expect(h.problem()).toBeNull();
});

test("problems are reported most severe first", () => {
  expect(SEVERITY).toEqual(["no_page", "no_audio", "disk_full", "service_down", "remote_silent"]);
  const h = setup({ d2: "remote" });
  h.tracker.pageConnected();
  h.join();
  h.tracker.delivery(false, "disk_full");
  for (let i = 0; i < 16; i++) {
    h.advance(2000);
    h.batch("mix", false);
    h.captions("d2");
  }
  expect(h.problem()).toBe("disk_full"); // remote_silent holds too
  h.advance(16_000);
  expect(h.problem()).toBe("no_audio"); // and now nothing arrives at all
});

test("not recording: only no_page is reported", () => {
  const h = setup({ d2: "remote" });
  h.ctx.recording = false;
  h.tracker.pageConnected();
  h.join();
  h.tracker.delivery(false, "disk_full");
  for (let i = 0; i < 20; i++) {
    h.advance(2000);
    h.captions("d2");
  }
  expect(h.problem()).toBeNull();

  const gone = setup();
  gone.ctx.recording = false;
  gone.join();
  gone.advance(11_000);
  expect(gone.problem()).toBe("no_page");
});

test("captions stall: someone else talking for a while with not one caption, never in silence or with captions coming", () => {
  const h = setup();
  h.join();
  const since = h.now;
  stream(h, 30_000, { remote: true });
  expect(h.tracker.captionsStalled(since, 45_000, 15_000)).toBe(false); // too short a window yet
  stream(h, 20_000, { remote: true });
  expect(h.tracker.captionsStalled(since, 45_000, 15_000)).toBe(true);
  h.captions("spaces/s/devices/2"); // a caption: the window starts again from it
  expect(h.tracker.captionsStalled(since, 45_000, 15_000)).toBe(false);
  const quiet = setup();
  quiet.join();
  const from = quiet.now;
  stream(quiet, 50_000, { self: true }); // only the user talks: nothing says captions should have come
  expect(quiet.tracker.captionsStalled(from, 45_000, 15_000)).toBe(false);
});

test("the user's shared tab audio is live audio, but neither someone else's voice nor the user's", () => {
  // A video with sound presented while a remote participant's captions come and none of their audio is heard.
  const video = (h: ReturnType<typeof setup>) => h.tracker.batch("source", h.now - 2000, 32_000, 16_000, Array(20).fill(0.02), true);
  const h = setup({ "spaces/s/devices/2": "remote" });
  h.tracker.pageConnected();
  h.join();
  for (let i = 0; i < 16; i++) {
    h.advance(2000);
    video(h);
    h.batch("mix", false);
    h.captions("spaces/s/devices/2");
  }
  expect(h.problem()).toBe("remote_silent"); // it does not hide a remote capture that stopped working
  // A video that talks for a minute without a caption is no sign that Meet's captions stopped.
  const quiet = setup();
  quiet.tracker.pageConnected();
  quiet.join();
  const from = quiet.now;
  for (let i = 0; i < 25; i++) {
    quiet.advance(2000);
    video(quiet);
    quiet.batch("self", false);
  }
  expect(quiet.tracker.captionsStalled(from, 45_000, 15_000)).toBe(false);
  // Alone it still says audio is arriving, and never that the user's own track is live.
  const only = setup();
  only.tracker.pageConnected();
  only.join();
  only.advance(16_000);
  video(only);
  expect(only.problem()).toBeNull();
  expect(only.tracker.callActive(false)).toBe(false);
});

test("the user's own presentation, a device nobody named, captioned while its video plays: the user's side, not a lost voice", () => {
  // The relay names no presentation device (it reaches Meet's channel with a parent and no name, and its tile says
  // "Your presentation"). The microphone is silent and nobody else talks: the only voice is the shared video.
  const video = (h: ReturnType<typeof setup>, voiced: boolean) =>
    h.tracker.batch("source", h.now - 2000, 32_000, 16_000, Array(20).fill(voiced ? 0.02 : 0), true);
  const h = setup();
  h.tracker.pageConnected();
  h.join();
  for (let i = 0; i < 30; i++) {
    h.advance(2000);
    video(h, true);
    h.batch("self", false);
    h.batch("mix", false);
    h.captions("spaces/s/devices/9");
  }
  expect(h.problem()).toBeNull();
  // Captions from such a device with the video silent are someone's whose audio never came, as before.
  for (let i = 0; i < 20; i++) {
    h.advance(2000);
    video(h, false);
    h.batch("self", false);
    h.batch("mix", false);
    h.captions("spaces/s/devices/9");
  }
  expect(h.problem()).toBe("remote_silent");
});

test("batches lost in an earlier call of the tab are not the current call's", () => {
  const tracker = new HealthTracker(() => 1_000_000);
  tracker.evicted(42);
  tracker.newCall();
  const ctx: HealthContext = { helloGaveUp: false, inCall: true, joinedAt: 1_000_000, recording: true, recordingFrom: 1_000_000, speaker: () => ({ name: null, self: false }) as unknown as Speaker };
  expect(tracker.state(ctx).lost).toBe(0);
  tracker.evicted(50);
  expect(tracker.state(ctx).lost).toBe(8);
});

test("a live self track means a call even when the Leave control was not seen; lost batches are reported", () => {
  const h = setup();
  h.tracker.pageConnected();
  expect(h.tracker.callActive(false)).toBe(false);
  h.advance(2000);
  h.batch("self", false);
  expect(h.tracker.callActive(false)).toBe(true);
  h.advance(16_000);
  expect(h.tracker.callActive(false)).toBe(false);
  h.tracker.evicted(42);
  h.tracker.evicted("x");
  expect(h.tracker.state(h.ctx).lost).toBe(42);
});

// ---- people in the room with the user ------------------------------------------------------------------------------
// Meet's adaptive audio (mul4zfg1-oloyr0): a device in the same room sends the user none of its audio, so its person is
// heard only in the user's own mic, and not at all while Meet sends exact silence from the user's device (it does while
// that device speaks). d2 and d4 are remote participants, d3 the device next to the user.

const LEVEL = { voiced: 0.02, quiet: 0.001, zero: 0 }; // quiet: a live mic below the voice threshold

function room() {
  const h = setup({ d2: "remote", d3: "remote", d4: "remote" });
  h.tracker.pageConnected();
  h.join();
  let u = 0;
  // `ms` of 2 s steps: a self batch at `mic` and a mix batch (voiced or silent) that have just ended, then `revisions`
  // of `device`'s caption reach the relay, a new utterance every 8 s; Meet dates them 1 s earlier, and `skew` ms more
  // on a local clock ahead of Meet's. The problem after each step.
  function talk(ms: number, mic: keyof typeof LEVEL, remote: boolean, device?: string, revisions = 2, skew = 0) {
    const problems: (string | null)[] = [];
    for (let t = 0; t < ms; t += 2000) {
      h.advance(2000);
      h.tracker.batch("self", h.now - 2000, 32_000, 16_000, Array.from({ length: 20 }, () => LEVEL[mic]));
      h.batch("mix", remote);
      if (device !== undefined) {
        if (t % 8000 === 0) u++;
        h.tracker.captions(Array.from({ length: revisions }, (_, v) => ({ s: "meet", d: device, u, v, x: "…", t: h.now - 1000 - skew })));
      }
      problems.push(h.problem());
    }
    return problems;
  }
  // d2 speaks, then twice: the neighbour speaks 12 s in the user's mic while the remote capture is silent, and d2
  // answers after a pause. The remote capture works on both sides of the neighbour's words: 36 revisions over 4
  // utterances, heard only in the mic, find it to be in the room.
  function neighbour() {
    const problems = talk(4000, "quiet", true, "d2");
    for (let i = 0; i < 2; i++) {
      problems.push(...talk(6000, "quiet", false), ...talk(12_000, "voiced", false, "d3", 3));
      problems.push(...talk(2000, "quiet", false), ...talk(4000, "quiet", true, "d2"));
    }
    return problems;
  }
  return { h, talk, neighbour };
}

test("a neighbour heard in the user's mic next to a working remote capture is found to be in the room: no alarm", () => {
  const { talk, neighbour } = room();
  expect(neighbour()).not.toContain("remote_silent");
  // Then a minute and a half of it alone, and a minute over exact silence from the user's device.
  expect(talk(90_000, "voiced", false, "d3")).not.toContain("remote_silent");
  expect(talk(60_000, "zero", false, "d3")).not.toContain("remote_silent");

  // Until someone else's audio follows its words, nothing tells it from a remote participant whose audio is lost:
  // the same minute and a half on its own raises remote_silent 30 s after the remote capture was last heard.
  const alone = room();
  alone.talk(4000, "quiet", true, "d2");
  alone.talk(6000, "quiet", false);
  expect(alone.talk(90_000, "voiced", false, "d3").indexOf("remote_silent")).toBe(12);
});

test("once found to be in the room, a neighbour's captions over exact silence from the user's device raise no alarm", () => {
  const found = room();
  found.neighbour();
  expect(found.talk(60_000, "zero", false, "d3")).not.toContain("remote_silent");
  // For the rest of the page, even after it is carried by remote audio more often than it was heard in the mic.
  found.talk(80_000, "quiet", true, "d3");
  expect(found.talk(60_000, "zero", false, "d3")).not.toContain("remote_silent");

  // One utterance in the mic is not enough to tell, however many revisions it has: the same minute raises
  // remote_silent (the neighbour was carried once, so nothing holds it back either).
  for (const revisions of [3, 8]) {
    const early = room();
    early.talk(4000, "quiet", true, "d3");
    early.talk(6000, "quiet", false);
    early.talk(8000, "voiced", false, "d3", revisions);
    early.talk(2000, "quiet", false);
    early.talk(4000, "quiet", true, "d2");
    expect(early.talk(60_000, "zero", false, "d3")).toContain("remote_silent");
  }
});

test("a remote capture that breaks raises remote_silent as soon as a remote participant speaks, the neighbour notwithstanding", () => {
  const { h, talk, neighbour } = room();
  neighbour();
  const lastRemote = h.now;
  talk(6000, "quiet", false);
  expect(talk(30_000, "voiced", false, "d3")).not.toContain("remote_silent");
  // The mix goes on arriving, silent: the remote participant is captioned while the user listens.
  expect(talk(10_000, "quiet", false, "d2").indexOf("remote_silent")).toBe(3);
  expect(h.tracker.state(h.ctx)).toMatchObject({ problem: "remote_silent", since: lastRemote });
  // The neighbour speaking in between changes nothing.
  expect(talk(10_000, "voiced", false, "d3")).toEqual(Array(5).fill("remote_silent"));
  // Nor does another device of the neighbour's (a presentation: its audio is remote audio), judged on its own.
  talk(24_000, "quiet", false);
  expect(talk(10_000, "quiet", false, "d4")).toContain("remote_silent");
});

test("a capture that breaks mid-call takes nobody for the room: the remote participant talking over the user's voice", () => {
  // A 1:1 call. d2 speaks 20 s over a working capture, then the capture breaks and the two talk for 40 s: d2's
  // captions come with the user's mic voiced, 60 revisions over 5 utterances the mic alone would give a neighbour.
  // No remote audio ever follows them, so none counts, and d2 stays a remote participant whose audio is lost.
  const { h, talk } = room();
  talk(20_000, "quiet", true, "d2", 3);
  const lastRemote = h.now;
  expect(talk(40_000, "voiced", false, "d2", 3).indexOf("remote_silent")).toBe(15); // 30 s after its last audio
  expect(talk(240_000, "quiet", false, "d2", 3)).toEqual(Array(120).fill("remote_silent"));
  expect(h.tracker.state(h.ctx)).toMatchObject({ problem: "remote_silent", since: lastRemote });

  // Remote audio more than a minute later (the capture came back) confirms nothing said while it was gone.
  const back = room();
  back.talk(10_000, "quiet", true, "d2");
  back.talk(8000, "quiet", false); // the capture breaks
  back.talk(40_000, "voiced", false, "d4", 3); // 60 revisions over 5 utterances with the user's mic voiced
  back.talk(70_000, "quiet", false);
  back.talk(4000, "quiet", true, "d2"); // the capture is back
  const since = back.h.now;
  back.talk(6000, "quiet", false);
  expect(back.talk(40_000, "zero", false, "d4").indexOf("remote_silent")).toBe(12); // 30 s after the audio came back
  expect(back.h.tracker.state(back.h.ctx).since).toBe(since);
});

test("a device heard only in the user's mic is held back only while the remote capture was heard within a minute", () => {
  // Heard in the mic right after the capture broke: no remote audio followed it, so it is not held back at all.
  const broke = room();
  broke.talk(10_000, "quiet", true, "d2");
  broke.talk(8000, "quiet", false); // the capture breaks
  broke.talk(4000, "voiced", false, "d4"); // d4's first words, the user talking over them
  const muted = broke.talk(180_000, "zero", false, "d4"); // then the user mutes, and d4 talks for 3 minutes
  expect(muted.indexOf("remote_silent")).toBe(9); // 30 s after the capture was last heard
  expect(muted.slice(9)).toEqual(Array(81).fill("remote_silent"));

  // Heard in the mic with remote audio on both sides: held back, too little to tell yet. The capture then breaks, the
  // user mutes and d4 talks on: from a minute after the capture was last heard its captions count again.
  const { h, talk } = room();
  talk(4000, "quiet", true, "d2");
  talk(6000, "quiet", false);
  talk(8000, "voiced", false, "d4");
  talk(2000, "quiet", false);
  talk(4000, "quiet", true, "d2");
  const lastRemote = h.now;
  talk(6000, "zero", false);
  const problems = talk(120_000, "zero", false, "d4");
  expect(problems.indexOf("remote_silent")).toBe(27); // 62 s after lastRemote
  expect(problems.slice(27)).toEqual(Array(33).fill("remote_silent"));
  expect(h.tracker.state(h.ctx)).toMatchObject({ problem: "remote_silent", since: lastRemote });
});

test("a remote participant heard in the user's mic while the remote capture does not work is not taken for the room", () => {
  // Speakers and no headphones: the remote voice reaches the user's mic. The capture never worked: no proof.
  const never = room();
  expect(never.talk(40_000, "voiced", false, "d2").indexOf("remote_silent")).toBe(15); // 30 s after the join
  expect(never.talk(60_000, "voiced", false, "d2")).toEqual(Array(30).fill("remote_silent"));

  // It worked a minute, then broke: heard in the mic since, but carried by remote audio more often before.
  const broke = room();
  broke.talk(60_000, "quiet", true, "d2");
  const problems = broke.talk(50_000, "voiced", false, "d2");
  expect(problems.indexOf("remote_silent")).toBe(15);
  expect(problems.slice(15)).toEqual(Array(10).fill("remote_silent"));
});

test("a neighbour who speaks first while the user's device sends exact silence raises remote_silent, as before", () => {
  // Exact silence tells nothing about where a person is, and no remote audio has shown the capture working: nothing
  // tells the neighbour from a remote participant whose audio is lost. Remote audio clears it as always, and once the
  // neighbour is heard in the user's mic between remote audio, it no longer counts.
  const { h, talk, neighbour } = room();
  expect(talk(40_000, "zero", false, "d3").indexOf("remote_silent")).toBe(15); // 30 s after the join
  expect(h.tracker.state(h.ctx).since).toBe(h.ctx.joinedAt);
  expect(neighbour()).not.toContain("remote_silent");
  expect(talk(60_000, "zero", false, "d3")).not.toContain("remote_silent");
});

// ---- the relay's clock ---------------------------------------------------------------------------------------------
// Captions are dated by Meet's server, which the page realm takes within 120 s of the local clock; the audio batches by
// the local clock. Captions are judged by when they reach the relay.

test("captions are judged by when they reach the relay, whatever time Meet gives them", () => {
  for (const offset of [-90_000, 90_000]) {
    const h = setup({ d2: "remote" });
    h.tracker.pageConnected();
    h.join();
    for (let i = 0; i < 16; i++) {
      h.advance(2000);
      h.batch("self", false);
      h.batch("mix", false);
      h.tracker.captions([{ s: "meet", d: "d2", u: i, v: 1, x: "…", t: h.now + offset }]);
    }
    expect(h.tracker.state(h.ctx)).toEqual({ problem: "remote_silent", since: h.ctx.joinedAt, lost: 0 });
  }

  // A message the page realm offers again (unacknowledged for a minute: a service outage) keeps the time it was sent.
  const again = setup({ d2: "remote" });
  again.tracker.pageConnected();
  again.join();
  for (let i = 0; i < 16; i++) {
    again.advance(2000);
    again.batch("self", false);
    again.batch("mix", false);
    again.tracker.captions([{ s: "meet", d: "d2", u: i, v: 1, x: "…", t: again.now - 71_000 }], again.now - 70_000);
  }
  expect(again.problem()).toBeNull();
});

test("a local clock off Meet's takes no remote participant for the room", () => {
  // Three minutes of a working 1:1 call, the user explaining and d2 asking back. Meet's time would set d2's captions in
  // the user's speech: before d2's words on a local clock 8 s ahead of Meet's, after them on one 12 s behind. Then the
  // capture breaks, the user mutes and d2 speaks for a minute.
  for (const skew of [8000, -12_000]) {
    const { talk } = room();
    for (let i = 0; i < 8; i++) {
      if (skew > 0) talk(16_000, "voiced", false);
      talk(6000, "quiet", true, "d2", 2, skew);
      if (skew < 0) talk(16_000, "voiced", false);
    }
    expect(talk(60_000, "zero", false, "d2", 2, skew)).toContain("remote_silent");
  }
});
