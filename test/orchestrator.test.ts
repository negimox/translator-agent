import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "events";
import { ConferenceTracker, prosodyTimeMs } from "../src/orchestrator/ConferenceTracker";
import { SpawnController } from "../src/orchestrator/SpawnController";
import type { OrchestratorConfig } from "../src/orchestrator/OrchestratorConfig";
import type {
  AgentExitedEvent,
  AgentStopReason,
  TrackedAgent,
} from "../src/orchestrator/types";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function config(overrides: Partial<OrchestratorConfig> = {}): OrchestratorConfig {
  return {
    webhookPort: 0,
    jitsiDomain: "meet.example",
    maxAgentsPerRoom: 4,
    maxTotalAgents: 20,
    spawnCooldownMs: 0,
    terminationGraceMs: 60000,
    minFreeMemoryMb: 400,
    agentMemoryEstimateMb: 330,
    respawnBaseDelayMs: 10,
    respawnMaxDelayMs: 40,
    botPagePortBase: 3010,
    healthPortBase: 8090,
    healthCheckIntervalMs: 10000,
    healthCheckMaxFailures: 3,
    maxRestartsPerWindow: 3,
    restartWindowMs: 600000,
    globalTokenBucketCapacity: 10,
    globalTokenBucketRefillRate: 1,
    mizanBaseUrl: "",
    mizanUsername: "",
    mizanPassword: "",
    agentDisplayNamePrefix: "translator-",
    sourceLanguage: "en",
    ttsSpeed: 1,
    translationTemplatePattern: "translator_{target}",
    shutdownTimeoutMs: 1000,
    agentStartupTimeoutMs: 1000,
    webhookAuthToken: "",
    apiAuthToken: "",
    logLevel: "error",
    transcriptsMode: "off",
    transcriptDir: "/tmp/unused",
    transcriptRetentionDays: 14,
    transcriptFinalizeGraceMs: 10,
    transcriptUploadUrl: "",
    ...overrides,
  };
}

/** Records spawns/kills; agents become "running" immediately. */
class FakeAgentManager extends EventEmitter {
  agents = new Map<string, TrackedAgent>();
  spawned: string[] = [];
  killed: Array<{ id: string; reason: AgentStopReason }> = [];

  getAgentsForRoom(roomName: string): TrackedAgent[] {
    return [...this.agents.values()].filter(
      (a) => a.roomName === roomName && this.isActiveAgent(a),
    );
  }
  getAgent(id: string) {
    return this.agents.get(id);
  }
  isActiveAgent(a: TrackedAgent) {
    return a.state === "spawning" || a.state === "running";
  }
  getTotalAgentCount() {
    return [...this.agents.values()].filter((a) => this.isActiveAgent(a)).length;
  }
  async spawnAgent(roomName: string, language: string): Promise<TrackedAgent> {
    const id = `${roomName}:${language}`;
    const agent: TrackedAgent = {
      id,
      roomName,
      language,
      state: "running",
      pid: 1,
      botPagePort: 0,
      healthPort: 0,
      spawnedAt: Date.now(),
      restartCount: 0,
      lastHealthCheck: null,
      consecutiveHealthFailures: 0,
    };
    this.agents.set(id, agent);
    this.spawned.push(id);
    return agent;
  }
  async killAgent(id: string, reason: AgentStopReason = "requested") {
    this.killed.push({ id, reason });
    this.agents.delete(id);
  }
  async killAllAgentsForRoom(roomName: string) {
    for (const a of this.getAgentsForRoom(roomName)) await this.killAgent(a.id);
  }
  /** Simulates the process exiting on its own (crash, kicked, ...). */
  crash(id: string, stopReason?: AgentStopReason) {
    const a = this.agents.get(id)!;
    this.agents.delete(id);
    const ev: AgentExitedEvent = {
      agentId: id,
      roomName: a.roomName,
      language: a.language,
      code: 1,
      signal: null,
      planned: stopReason === "requested" || stopReason === "restart",
      stopReason,
    };
    this.emit("agent-exited", ev);
  }
}

const ROOM = "1764310000000-clinic";
const jid = (n: string, domain = "meet.jitsi") => `${n}-0000-4000-8000-000000000000@${domain}/res${n}`;

function joined(tracker: ConferenceTracker, node: string, domain?: string) {
  tracker.onOccupantJoined({
    event_name: "muc-occupant-joined",
    room_name: ROOM,
    room_jid: `${ROOM}@muc.meet.jitsi`,
    is_breakout: false,
    active_occupants_count: 0,
    occupant: { occupant_jid: jid(node, domain), joined_at: Date.now() },
  });
}

function language(tracker: ConferenceTracker, node: string, lang: string, name = `user ${node}`) {
  tracker.onLanguageChanged({
    event_name: "muc-occupant-language-changed",
    room_name: ROOM,
    room_jid: `${ROOM}@muc.meet.jitsi`,
    is_breakout: false,
    occupant: { occupant_jid: jid(node), name, spoken_language: lang },
  });
}

function setup(cfg: Partial<OrchestratorConfig> = {}, memoryMb = 4000) {
  const tracker = new ConferenceTracker();
  const agents = new FakeAgentManager();
  let memory = memoryMb;
  const controller = new SpawnController(config(cfg), tracker, agents as any, {
    memoryProbe: () => memory,
  });
  controller.start();
  return { tracker, agents, controller, setMemory: (mb: number) => (memory = mb) };
}

test("tracker keeps a language that arrived before the join event", () => {
  const tracker = new ConferenceTracker();
  language(tracker, "aaaa1111", "hi");
  joined(tracker, "aaaa1111");
  assert.deepEqual([...tracker.getRoomLanguages(ROOM)], ["hi"]);
  assert.equal(tracker.getLanguageSpeakerCount(ROOM), 1);
});

test("tracker counts only people with a language; recorder and agents are excluded", () => {
  const tracker = new ConferenceTracker();
  joined(tracker, "aaaa1111");
  language(tracker, "aaaa1111", "en");
  joined(tracker, "bbbb2222"); // still on the language dialog
  joined(tracker, "recorder", "hidden.meet.jitsi");
  joined(tracker, "cccc3333");
  language(tracker, "cccc3333", "hi", "translator-hi"); // shouldn't happen, but is ignored
  assert.equal(tracker.getLanguageSpeakerCount(ROOM), 1);
  assert.ok(tracker.getRecorder(ROOM));
  assert.deepEqual([...tracker.getRoomLanguages(ROOM)], ["en"]);
});

test("tracker maps an agent's speakerId (endpoint ID) to the participant", () => {
  const tracker = new ConferenceTracker();
  joined(tracker, "a1c4c9cc");
  language(tracker, "a1c4c9cc", "hi", "Dr. Rao");
  const p = tracker.findByEndpointId(ROOM, "a1c4c9cc");
  assert.equal(p?.displayName, "Dr. Rao");
  assert.equal(p?.spokenLanguage, "hi");
});

test("all three languages get an agent when the third arrives during the cooldown", async () => {
  const { tracker, agents, controller } = setup({ spawnCooldownMs: 60 });
  joined(tracker, "aaaa1111");
  language(tracker, "aaaa1111", "en");
  joined(tracker, "bbbb2222");
  language(tracker, "bbbb2222", "ar");
  await sleep(20);
  assert.deepEqual(agents.spawned.sort(), [`${ROOM}:ar`, `${ROOM}:en`]);
  // Hindi arrives (language first, join second) while the cooldown runs
  language(tracker, "cccc3333", "hi");
  joined(tracker, "cccc3333");
  await sleep(20);
  assert.equal(agents.spawned.length, 2, "still in cooldown");
  await sleep(120);
  assert.ok(agents.spawned.includes(`${ROOM}:hi`), "hi spawned after cooldown");
  controller.stop();
});

test("freshly spawned agents are not counted against the people in the room", async () => {
  const { tracker, agents, controller } = setup();
  joined(tracker, "aaaa1111");
  language(tracker, "aaaa1111", "en");
  joined(tracker, "bbbb2222");
  language(tracker, "bbbb2222", "hi");
  await sleep(20);
  assert.equal(agents.spawned.length, 2);
  assert.equal(
    (controller.getDiagnostics().pendingTerminations as string[]).length,
    0,
    "no termination scheduled right after spawning",
  );
  controller.stop();
});

test("spawning waits while free memory is too low and resumes when it recovers", async () => {
  const { tracker, agents, controller, setMemory } = setup({}, 500);
  joined(tracker, "aaaa1111");
  language(tracker, "aaaa1111", "en");
  joined(tracker, "bbbb2222");
  language(tracker, "bbbb2222", "hi");
  await sleep(20);
  assert.equal(agents.spawned.length, 0);
  assert.deepEqual(controller.getDiagnostics().deferredRooms, [ROOM]);
  setMemory(3000);
  joined(tracker, "dddd4444"); // any event re-evaluates; the timer would too
  await sleep(20);
  assert.equal(agents.spawned.length, 2);
  controller.stop();
});

test("an agent that crashes is spawned again after a backoff", async () => {
  const { tracker, agents, controller } = setup();
  joined(tracker, "aaaa1111");
  language(tracker, "aaaa1111", "en");
  joined(tracker, "bbbb2222");
  language(tracker, "bbbb2222", "hi");
  await sleep(20);
  agents.crash(`${ROOM}:hi`);
  assert.deepEqual(controller.getDiagnostics().pendingRespawns, [`${ROOM}:hi`]);
  await sleep(60);
  assert.equal(agents.spawned.filter((id) => id === `${ROOM}:hi`).length, 2);
  controller.stop();
});

test("a planned stop is not respawned, and a crash loop gives up", async () => {
  const { tracker, agents, controller } = setup({ maxRestartsPerWindow: 2 });
  joined(tracker, "aaaa1111");
  language(tracker, "aaaa1111", "en");
  joined(tracker, "bbbb2222");
  language(tracker, "bbbb2222", "hi");
  await sleep(20);

  agents.crash(`${ROOM}:en`, "requested");
  await sleep(30);
  assert.equal(agents.spawned.filter((id) => id === `${ROOM}:en`).length, 1);

  for (let i = 0; i < 3; i++) {
    if (agents.getAgent(`${ROOM}:hi`)) agents.crash(`${ROOM}:hi`, "startup-timeout");
    await sleep(80);
  }
  const hiSpawns = agents.spawned.filter((id) => id === `${ROOM}:hi`).length;
  assert.equal(hiSpawns, 3, "initial + 2 respawns, then it stops trying");
  assert.deepEqual(controller.getDiagnostics().crashLooping, [`${ROOM}:hi`]);
  controller.stop();
});

test("tracker converts event_sync's os.time() seconds to milliseconds", () => {
  const tracker = new ConferenceTracker();
  const seen: Array<[string, number]> = [];
  tracker.on("recorder-joined", (e: { joinedAt: number }) => seen.push(["joined", e.joinedAt]));
  tracker.on("recorder-left", (e: { leftAt: number }) => seen.push(["left", e.leftAt]));
  const base = { room_name: ROOM, room_jid: `${ROOM}@muc.meet.jitsi`, is_breakout: false };
  const recorder = jid("recorder", "hidden.meet.jitsi");
  tracker.onRoomCreated({ ...base, event_name: "muc-room-created", created_at: 1795897200 });
  tracker.onOccupantJoined({
    ...base,
    event_name: "muc-occupant-joined",
    active_occupants_count: 1,
    occupant: { occupant_jid: recorder, joined_at: 1795897294 },
  });
  tracker.onOccupantLeft({
    ...base,
    event_name: "muc-occupant-left",
    active_occupants_count: 0,
    occupant: { occupant_jid: recorder, joined_at: 1795897294, left_at: 1795897520 },
  });
  assert.equal(tracker.getRoom(ROOM)?.createdAt, 1795897200000);
  assert.deepEqual(seen, [["joined", 1795897294000], ["left", 1795897520000]]);
  assert.equal(prosodyTimeMs(1795897294123), 1795897294123, "milliseconds pass through");
  assert.equal(prosodyTimeMs(0), undefined);
  assert.equal(prosodyTimeMs(undefined), undefined);
});
