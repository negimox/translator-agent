/**
 * Agent Manager (Phase 7)
 *
 * Manages translator agent child processes: spawning, killing,
 * port assignment, and IPC communication for rate limit updates.
 */

import { EventEmitter } from "events";
import { ChildProcess, fork } from "child_process";
import * as path from "path";
import * as readline from "readline";
import { createLogger } from "../logger";
import {
  TrackedAgent,
  AgentState,
  AgentExitedEvent,
  AgentStopReason,
  AgentTranscriptEvent,
  RateLimitUpdateMessage,
  TranscriptSegmentMessage,
} from "./types";
import { OrchestratorConfig } from "./OrchestratorConfig";
import { PortAllocator } from "./PortAllocator";
import { ConferenceTracker } from "./ConferenceTracker";
import { computePerAgentRateLimit } from "./rateLimit";
import {
  AGENT_INSTANCE_ENV,
  ORCHESTRATOR_PID_ENV,
  isProcessAlive,
  reapMarkedProcesses,
} from "./processReaper";

const logger = createLogger("AgentManager");

const CHILD_LEVEL = /\] \[(DEBUG|INFO|WARN|ERROR)\] /;

/** Re-logs one line of agent output at the level the agent used. */
function relayChildLine(
  agentId: string,
  line: string,
  fallback: "debug" | "warn",
  suffix = "",
): void {
  if (!line.trim()) return;
  const level = (CHILD_LEVEL.exec(line)?.[1].toLowerCase() ?? fallback) as
    | "debug"
    | "info"
    | "warn"
    | "error";
  logger[level](`[${agentId}${suffix}] ${line}`);
}

export class AgentManager extends EventEmitter {
  private config: OrchestratorConfig;
  private portAllocator: PortAllocator;
  private tracker: ConferenceTracker | null = null;
  private agents: Map<string, TrackedAgent> = new Map();
  private processes: Map<string, ChildProcess> = new Map();
  private startupTimers: Map<string, NodeJS.Timeout> = new Map();

  constructor(config: OrchestratorConfig, portAllocator: PortAllocator) {
    super();
    this.config = config;
    this.portAllocator = portAllocator;
    logger.info("AgentManager initialized");
  }

  /**
   * Kills agents and Chrome processes left by an orchestrator that is no
   * longer running (for example after it was SIGKILLed). Call once at
   * startup, before any agent is spawned.
   */
  reapOrphansFromPreviousRun(): number[] {
    const pids = reapMarkedProcesses(
      (p) =>
        p.orchestratorPid !== process.pid &&
        (p.orchestratorPid === null || !isProcessAlive(p.orchestratorPid)),
    );
    if (pids.length > 0) {
      logger.warn("Killed agent processes left by a previous orchestrator", {
        count: pids.length,
        pids,
      });
    }
    return pids;
  }

  /**
   * Sets the ConferenceTracker reference (set after construction to avoid circular deps).
   */
  setTracker(tracker: ConferenceTracker): void {
    this.tracker = tracker;
  }

  /**
   * Spawns a new translator agent for a room/language pair.
   * @param roomLanguages All languages present in the room. Used to compute
   *   the agent's SOURCE_LANGUAGE (informational: the pipeline detects the
   *   spoken language per sentence). For 2-language rooms (e.g., [en, hi]),
   *   translator-en gets SOURCE_LANGUAGE=hi and vice versa. For 3+ languages,
   *   SOURCE_LANGUAGE is set to 'auto' to let DeepL auto-detect.
   */
  async spawnAgent(
    roomName: string,
    language: string,
    roomLanguages?: string[],
  ): Promise<TrackedAgent> {
    const agentId = `${roomName}:${language}`;

    // Check if already running
    const existing = this.agents.get(agentId);
    if (existing && this.isActiveAgent(existing)) {
      logger.warn("Agent already running", { agentId });
      return existing;
    }

    // Check limits
    if (this.getTotalAgentCount() >= this.config.maxTotalAgents) {
      throw new Error(
        `Total agent limit reached: ${this.config.maxTotalAgents}`,
      );
    }

    const roomAgents = this.getAgentsForRoom(roomName);
    if (roomAgents.length >= this.config.maxAgentsPerRoom) {
      throw new Error(
        `Per-room agent limit reached: ${this.config.maxAgentsPerRoom}`,
      );
    }

    // Allocate ports
    const { botPagePort, healthPort } = this.portAllocator.allocate();

    // Create tracked agent
    const agent: TrackedAgent = {
      id: agentId,
      roomName,
      language,
      state: "spawning",
      pid: null,
      botPagePort,
      healthPort,
      spawnedAt: Date.now(),
      restartCount: existing?.restartCount || 0,
      lastHealthCheck: null,
      consecutiveHealthFailures: 0,
    };

    this.agents.set(agentId, agent);

    // Build environment for child process
    const childEnv = this.buildChildEnv(
      roomName,
      language,
      botPagePort,
      healthPort,
      roomLanguages,
    );
    // Chrome inherits these, so whatever the agent leaves behind can be
    // found and killed after it exits (see processReaper).
    const instanceId = `${agentId}#${Date.now()}#${Math.random().toString(36).slice(2, 10)}`;
    childEnv[AGENT_INSTANCE_ENV] = instanceId;
    childEnv[ORCHESTRATOR_PID_ENV] = String(process.pid);

    // Fork the child process
    const agentEntryPoint = path.resolve(__dirname, "../../dist/index.js");
    logger.info("Spawning agent", {
      agentId,
      entryPoint: agentEntryPoint,
      botPagePort,
      healthPort,
    });

    try {
      const child = fork(agentEntryPoint, [], {
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe", "ipc"],
        silent: true,
        // Own process group, so signals meant for the orchestrator's group
        // (Ctrl-C in a terminal) reach the orchestrator, which stops agents
        // in order. Chrome is NOT in this group: Puppeteer starts it detached
        // in a group of its own, and processReaper cleans it up.
        detached: process.platform !== "win32",
      });

      agent.pid = child.pid || null;
      this.processes.set(agentId, child);

      // Pipe child stdout/stderr with agent prefix, at the level each line
      // was logged with (stdout used to be relayed at debug, which hid the
      // agents' info lines whenever the orchestrator ran at LOG_LEVEL=info).
      if (child.stdout) {
        readline
          .createInterface({ input: child.stdout })
          .on("line", (line) => relayChildLine(agentId, line, "debug"));
      }
      if (child.stderr) {
        readline
          .createInterface({ input: child.stderr })
          .on("line", (line) => relayChildLine(agentId, line, "warn", ":stderr"));
      }

      // Handle child exit ("error" and "exit" can both fire; handle once)
      let gone = false;
      const onGone = (code: number | null, signal: string | null) => {
        if (gone) return;
        gone = true;
        this.handleAgentExit(agentId, child, code, signal, instanceId);
      };
      child.on("exit", (code, signal) => {
        logger.info("Agent process exited", { agentId, code, signal });
        onGone(code, signal);
      });

      child.on("error", (err) => {
        logger.error("Agent process error", { agentId, error: err.message });
        onGone(1, null);
      });

      // Handle IPC messages from child
      child.on("message", (msg: unknown) => {
        this.handleChildMessage(agentId, msg);
      });

      // Set startup timeout — agent must send "agent-ready" within this period
      const startupTimer = setTimeout(() => {
        this.startupTimers.delete(agentId);
        const currentAgent = this.agents.get(agentId);
        if (currentAgent && currentAgent.state === "spawning") {
          logger.error("Agent startup timeout", { agentId });
          this.killAgent(agentId, "startup-timeout").catch((err) =>
            logger.error("Failed to kill timed-out agent", {
              agentId,
              error: String(err),
            }),
          );
        }
      }, this.config.agentStartupTimeoutMs);
      this.startupTimers.set(agentId, startupTimer);

      // Broadcast updated rate limits to all agents
      this.broadcastRateLimitUpdate();

      logger.info("Agent spawned", { agentId, pid: agent.pid });
      this.emit("agent-spawned", { agentId, roomName, language });
      return agent;
    } catch (error) {
      // Spawn failed — clean up
      agent.state = "failed";
      this.portAllocator.release(botPagePort, healthPort);
      const errMsg = error instanceof Error ? error.message : String(error);
      logger.error("Failed to spawn agent", { agentId, error: errMsg });
      throw error;
    }
  }

  /**
   * Kills a running agent and waits for its process to exit.
   * @param reason Why it is stopped. "requested" and "restart" are planned;
   *   any other reason lets SpawnController start a replacement.
   */
  async killAgent(
    agentId: string,
    reason: AgentStopReason = "requested",
  ): Promise<void> {
    const agent = this.agents.get(agentId);
    if (!agent) {
      logger.warn("Agent not found for kill", { agentId });
      return;
    }

    if (agent.state === "stopping" || agent.state === "stopped") {
      return;
    }

    agent.state = "stopping";
    agent.stopReason = agent.stopReason ?? reason;
    const child = this.processes.get(agentId);
    const isAlive = (c: ChildProcess) =>
      c.exitCode === null && c.signalCode === null;

    if (!child || !isAlive(child)) {
      // Nothing left to stop.
      this.cleanupAgent(agentId);
      return;
    }

    logger.info("Sending SIGTERM to agent", {
      agentId,
      pid: agent.pid,
      reason: agent.stopReason,
    });
    try {
      child.kill("SIGTERM");
    } catch {
      /* already dead */
    }

    // Force kill (whole process group, Chrome included) after 10 seconds
    const forceKillTimer = setTimeout(() => {
      if (isAlive(child)) {
        logger.warn("Force killing agent", { agentId, pid: child.pid });
        // Chrome is cleaned up in handleAgentExit once the agent is gone.
        this.killProcessGroup(child, "SIGKILL");
      }
    }, 10000);

    await new Promise<void>((resolve) => {
      if (!isAlive(child)) {
        resolve();
        return;
      }
      child.once("exit", () => resolve());
    });
    clearTimeout(forceKillTimer);
  }

  /**
   * Sends a signal to the agent's own process group (it is forked
   * detached), falling back to the agent process alone. Chrome is not in
   * this group; see processReaper. Errors are ignored: the group may
   * already be gone.
   */
  private killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
    if (!child.pid) return;
    try {
      if (process.platform !== "win32") {
        process.kill(-child.pid, signal);
        return;
      }
    } catch {
      /* group gone or not a group leader; fall back */
    }
    try {
      child.kill(signal);
    } catch {
      /* already dead */
    }
  }

  /**
   * Kills all agents for a specific room.
   */
  async killAllAgentsForRoom(roomName: string): Promise<void> {
    const agents = this.getAgentsForRoom(roomName);
    await Promise.all(agents.map((a) => this.killAgent(a.id)));
  }

  /**
   * Kills all running agents.
   */
  async killAllAgents(): Promise<void> {
    const allAgents = Array.from(this.agents.values());
    await Promise.all(allAgents.map((a) => this.killAgent(a.id)));
  }

  /**
   * Gets a tracked agent by ID.
   */
  getAgent(agentId: string): TrackedAgent | undefined {
    return this.agents.get(agentId);
  }

  /**
   * Returns true if the agent is in an active state (spawning or running).
   */
  isActiveAgent(agent: TrackedAgent): boolean {
    return agent.state === "spawning" || agent.state === "running";
  }

  /**
   * Gets all agents for a room (any state).
   */
  getAgentsForRoom(roomName: string): TrackedAgent[] {
    return Array.from(this.agents.values()).filter(
      (a) => a.roomName === roomName && this.isActiveAgent(a),
    );
  }

  /**
   * Gets all tracked agents.
   */
  getAllAgents(): TrackedAgent[] {
    return Array.from(this.agents.values());
  }

  /**
   * Gets the count of active (spawning/running) agents.
   */
  getTotalAgentCount(): number {
    return Array.from(this.agents.values()).filter((a) => this.isActiveAgent(a))
      .length;
  }

  /**
   * Broadcasts rate limit update to all running agents via IPC.
   * Each agent gets: globalCapacity / totalActiveAgents
   */
  broadcastRateLimitUpdate(): void {
    const activeCount = this.getTotalAgentCount();
    if (activeCount === 0) return;

    const { capacity: perAgentCapacity, refillRate: perAgentRefillRate } =
      computePerAgentRateLimit(
        this.config.globalTokenBucketCapacity,
        this.config.globalTokenBucketRefillRate,
        activeCount,
      );

    const msg: RateLimitUpdateMessage = {
      type: "rate-limit-update",
      capacity: perAgentCapacity,
      refillRate: perAgentRefillRate,
    };

    logger.info("Broadcasting rate limit update", {
      activeCount,
      perAgentCapacity: perAgentCapacity.toFixed(2),
      perAgentRefillRate: perAgentRefillRate.toFixed(2),
    });

    for (const [agentId, child] of this.processes.entries()) {
      const agent = this.agents.get(agentId);
      if (agent && agent.state === "running" && child.connected) {
        try {
          child.send(msg);
        } catch (error) {
          logger.warn("Failed to send IPC to agent", { agentId });
        }
      }
    }
  }

  /**
   * Restarts a failed agent. Used by AgentWatchdog.
   */
  async restartAgent(agentId: string): Promise<void> {
    const agent = this.agents.get(agentId);
    if (!agent) return;

    const { roomName, language, restartCount } = agent;
    logger.info("Restarting agent", {
      agentId,
      restartCount,
    });

    await this.killAgent(agentId, "restart");

    // Look up current room languages from ConferenceTracker for correct
    // SOURCE_LANGUAGE computation on restart.
    let roomLanguages: string[] | undefined;
    if (this.tracker) {
      roomLanguages = Array.from(this.tracker.getRoomLanguages(roomName));
    }

    // spawnAgent picks up restartCount from existing entry, but killAgent
    // now deletes the entry. Pass the incremented count via a temporary entry.
    const newAgent = await this.spawnAgent(roomName, language, roomLanguages);
    newAgent.restartCount = restartCount + 1;
  }

  /**
   * Builds the environment variables for a child agent process.
   *
   * Computes SOURCE_LANGUAGE per-agent based on room languages:
   * - 2-language room (en + hi): translator-hi → SOURCE_LANGUAGE=en, translator-en → SOURCE_LANGUAGE=hi
   * - 3+ language room: SOURCE_LANGUAGE=auto (rely on DeepL auto-detection)
   * - Unknown/missing: SOURCE_LANGUAGE=auto (safe default)
   */
  private buildChildEnv(
    roomName: string,
    language: string,
    botPagePort: number,
    healthPort: number,
    roomLanguages?: string[],
  ): NodeJS.ProcessEnv {
    // Compute the source language for this agent.
    // The agent translates FROM other languages TO its target language.
    let sourceLanguage: string;

    if (roomLanguages && roomLanguages.length > 0) {
      // Filter out this agent's own target language to get "other" languages
      const otherLanguages = roomLanguages.filter((l) => l !== language);

      if (otherLanguages.length === 1) {
        // 2-language room: source is the single other language
        sourceLanguage = otherLanguages[0];
      } else if (otherLanguages.length > 1) {
        // 3+ language room: multiple source languages, use auto-detect
        sourceLanguage = "auto";
      } else {
        // Only this agent's language in the room (shouldn't happen during spawn)
        sourceLanguage = "auto";
      }
    } else {
      // Room languages not available — use auto-detect as safe default
      sourceLanguage = "auto";
    }

    logger.debug("Computed agent source language", {
      agentId: `${roomName}:${language}`,
      targetLanguage: language,
      sourceLanguage,
      roomLanguages: roomLanguages || [],
    });

    return {
      ...process.env,
      JITSI_DOMAIN: this.config.jitsiDomain,
      ROOM_NAME: roomName,
      TARGET_LANGUAGE: language,
      SOURCE_LANGUAGE: sourceLanguage,
      BOT_PAGE_PORT: String(botPagePort),
      HEALTH_PORT: String(healthPort),
      MIZAN_BASE_URL: this.config.mizanBaseUrl,
      MIZAN_USERNAME: this.config.mizanUsername,
      MIZAN_PASSWORD: this.config.mizanPassword,
      AGENT_DISPLAY_NAME_PREFIX: this.config.agentDisplayNamePrefix,
      TTS_SPEED: String(this.config.ttsSpeed),
      TRANSLATION_TEMPLATE_PATTERN: this.config.translationTemplatePattern,
      LOG_LEVEL: this.config.logLevel,
      // Disable debug mode for orchestrated agents
      DEBUG_MODE: "false",
    };
  }

  /**
   * Handles agent process exit.
   */
  private handleAgentExit(
    agentId: string,
    child: ChildProcess,
    code: number | null,
    signal: string | null,
    instanceId: string,
  ): void {
    // Anything still running in the agent's own process group.
    this.killProcessGroup(child, "SIGKILL");
    // Chrome, in its own process group. After a normal shutdown the agent has
    // already closed it and nothing is found; after a SIGKILL it would stay
    // in the meeting as a second, silent translator.
    const leftBehind = reapMarkedProcesses((p) => p.instance === instanceId);
    if (leftBehind.length > 0) {
      logger.warn("Killed processes the agent left behind", {
        agentId,
        pids: leftBehind,
      });
    }

    // A late exit from a process that has already been replaced.
    if (this.processes.get(agentId) !== child) return;

    const agent = this.agents.get(agentId);
    this.cleanupAgent(agentId);
    if (agent) {
      const stopReason = agent.stopReason;
      const event: AgentExitedEvent = {
        agentId,
        roomName: agent.roomName,
        language: agent.language,
        code,
        signal,
        planned: stopReason === "requested" || stopReason === "restart",
        stopReason,
      };
      this.emit("agent-exited", event);
    }

    // Broadcast updated rate limits after an agent exits
    this.broadcastRateLimitUpdate();
  }

  /**
   * Cleans up agent state after exit.
   */
  private cleanupAgent(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (agent) {
      this.portAllocator.release(agent.botPagePort, agent.healthPort);
    }
    const startupTimer = this.startupTimers.get(agentId);
    if (startupTimer) {
      clearTimeout(startupTimer);
      this.startupTimers.delete(agentId);
    }
    this.processes.delete(agentId);
    this.agents.delete(agentId);
  }

  /**
   * Handles IPC messages from child agents.
   */
  private handleChildMessage(agentId: string, msg: unknown): void {
    if (!msg || typeof msg !== "object") return;

    const message = msg as Record<string, unknown>;

    if (message.type === "agent-ready") {
      const agent = this.agents.get(agentId);
      if (agent && agent.state === "spawning") {
        agent.state = "running";
        logger.info("Agent ready", { agentId });

        // Clear startup timeout
        const timer = this.startupTimers.get(agentId);
        if (timer) {
          clearTimeout(timer);
          this.startupTimers.delete(agentId);
        }

        // Now safe to include in rate distribution
        this.broadcastRateLimitUpdate();
      }
    } else if (message.type === "metrics") {
      this.emit("agent-metrics", { agentId, metrics: message.pipelineMetrics });
    } else if (message.type === "transcript-segment") {
      const agent = this.agents.get(agentId);
      if (
        !agent ||
        typeof message.source !== "string" ||
        typeof message.target !== "string" ||
        typeof message.speakerId !== "string"
      ) {
        return;
      }
      const { type: _type, ...segment } =
        message as unknown as TranscriptSegmentMessage;
      const event: AgentTranscriptEvent = {
        ...segment,
        agentId,
        roomName: agent.roomName,
        targetLanguage: agent.language,
      };
      this.emit("agent-transcript", event);
    }
  }
}
