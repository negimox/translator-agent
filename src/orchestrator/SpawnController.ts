/**
 * Spawn Controller (Phase 7)
 *
 * Decision engine for spawning/terminating translator agents based on
 * conference state (participants, languages). Listens to ConferenceTracker
 * events and delegates to AgentManager.
 */

import { createLogger } from "../logger";
import { OrchestratorConfig } from "./OrchestratorConfig";
import { ConferenceTracker } from "./ConferenceTracker";
import { AgentManager } from "./AgentManager";
import { AgentExitedEvent } from "./types";
import { availableMemoryMb } from "./systemMemory";

const logger = createLogger("SpawnController");

export interface SpawnControllerOptions {
  /** Returns available memory in MB. Injectable for tests. */
  memoryProbe?: () => number;
}

/** How long to wait before re-checking a room that was short of memory. */
const MEMORY_RETRY_MS = 15000;

export class SpawnController {
  private config: OrchestratorConfig;
  private tracker: ConferenceTracker;
  private agentManager: AgentManager;

  private spawnCooldowns: Map<string, number> = new Map(); // roomName → last spawn timestamp
  private terminationTimers: Map<string, NodeJS.Timeout> = new Map(); // agentId → grace period timer
  private roomLocks: Map<string, Promise<void>> = new Map(); // roomName → serialization chain
  private deferredSpawns: Map<string, NodeJS.Timeout> = new Map(); // roomName → re-evaluation timer
  private respawnTimers: Map<string, NodeJS.Timeout> = new Map(); // agentId → backoff timer
  private unplannedExits: Map<string, number[]> = new Map(); // agentId → exit timestamps
  private memoryProbe: () => number;

  // Bound event handlers (for cleanup)
  private boundOnSpawnEval: (data: { roomName: string }) => void;
  private boundOnTermEval: (data: { roomName: string }) => void;
  private boundOnRoomDestroyed: (data: { roomName: string }) => void;
  private boundOnAgentExited: (event: AgentExitedEvent) => void;

  constructor(
    config: OrchestratorConfig,
    tracker: ConferenceTracker,
    agentManager: AgentManager,
    options: SpawnControllerOptions = {},
  ) {
    this.config = config;
    this.tracker = tracker;
    this.agentManager = agentManager;
    this.memoryProbe = options.memoryProbe || (() => availableMemoryMb());
    this.boundOnAgentExited = (event) => this.onAgentExited(event);

    this.boundOnSpawnEval = (data) => {
      this.withRoomLock(data.roomName, () =>
        this.evaluateSpawn(data.roomName),
      ).catch((err) =>
        logger.error("Unhandled error in spawn evaluation", {
          roomName: data.roomName,
          error: String(err),
        }),
      );
    };
    this.boundOnTermEval = (data) => {
      this.withRoomLock(data.roomName, () =>
        this.evaluateTermination(data.roomName),
      ).catch((err) =>
        logger.error("Unhandled error in termination evaluation", {
          roomName: data.roomName,
          error: String(err),
        }),
      );
    };
    this.boundOnRoomDestroyed = (data) => {
      this.onRoomDestroyed(data.roomName).catch((err) =>
        logger.error("Unhandled error in room destroyed handler", {
          roomName: data.roomName,
          error: String(err),
        }),
      );
    };

    logger.info("SpawnController initialized");
  }

  /**
   * Start listening to tracker events.
   */
  start(): void {
    this.tracker.on("spawn-evaluation-needed", this.boundOnSpawnEval);
    this.tracker.on("termination-evaluation-needed", this.boundOnTermEval);
    this.tracker.on("room-destroyed", this.boundOnRoomDestroyed);
    this.agentManager.on("agent-exited", this.boundOnAgentExited);
    logger.info("SpawnController started");
  }

  /**
   * Stop listening and clear all timers.
   */
  stop(): void {
    this.tracker.removeListener(
      "spawn-evaluation-needed",
      this.boundOnSpawnEval,
    );
    this.tracker.removeListener(
      "termination-evaluation-needed",
      this.boundOnTermEval,
    );
    this.tracker.removeListener("room-destroyed", this.boundOnRoomDestroyed);
    this.agentManager.removeListener("agent-exited", this.boundOnAgentExited);

    for (const timer of [
      ...this.terminationTimers.values(),
      ...this.deferredSpawns.values(),
      ...this.respawnTimers.values(),
    ]) {
      clearTimeout(timer);
    }
    this.terminationTimers.clear();
    this.deferredSpawns.clear();
    this.respawnTimers.clear();
    this.unplannedExits.clear();
    this.spawnCooldowns.clear();
    this.roomLocks.clear();
    logger.info("SpawnController stopped");
  }

  /**
   * Serializes async operations per room to prevent race conditions.
   */
  private async withRoomLock(
    roomName: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    const prev = this.roomLocks.get(roomName) || Promise.resolve();
    const next = prev.then(fn, fn);
    this.roomLocks.set(roomName, next);
    next.finally(() => {
      if (this.roomLocks.get(roomName) === next) {
        this.roomLocks.delete(roomName);
      }
    });
    return next;
  }

  /**
   * Evaluate whether to spawn agents for a room.
   * Called on language-changed and occupant-joined events.
   */
  private async evaluateSpawn(roomName: string): Promise<void> {
    try {
      const languages = this.tracker.getRoomLanguages(roomName);
      const speakers = this.tracker.getLanguageSpeakerCount(roomName);
      const existingAgents = this.agentManager.getAgentsForRoom(roomName);

      logger.debug("Evaluating spawn", {
        roomName,
        languages: Array.from(languages),
        speakers,
        existingAgents: existingAgents.length,
      });

      // Need at least 2 people with 2+ languages for translation to be useful
      if (this.shouldHaveNoAgents(speakers, languages)) {
        // Conditions not met — evaluate if we should terminate existing agents
        if (existingAgents.length > 0) {
          await this.evaluateTermination(roomName);
        }
        return;
      }

      // Check spawn cooldown per room; come back when it ends instead of
      // dropping the spawn (a third language often arrives seconds later).
      const lastSpawn = this.spawnCooldowns.get(roomName) || 0;
      const remainingMs = this.config.spawnCooldownMs - (Date.now() - lastSpawn);
      if (remainingMs > 0) {
        logger.debug("Spawn cooldown active, re-evaluating later", {
          roomName,
          remainingMs,
        });
        this.deferSpawnEvaluation(roomName, remainingMs + 50);
        return;
      }

      // For each language, check if we need an agent
      for (const language of languages) {
        const agentId = `${roomName}:${language}`;

        // Cancel any pending termination for this agent
        this.cancelTermination(agentId);

        // Check if agent already exists (or is being stopped/restarted)
        const existing = this.agentManager.getAgent(agentId);
        if (
          existing &&
          (this.agentManager.isActiveAgent(existing) ||
            existing.state === "stopping")
        ) {
          continue;
        }

        // A respawn is already scheduled, or the agent keeps dying
        if (this.respawnTimers.has(agentId)) continue;
        if (this.isCrashLooping(agentId)) {
          logger.warn("Agent keeps exiting, not spawning it again yet", {
            agentId,
            exits: this.recentUnplannedExits(agentId).length,
            windowMs: this.config.restartWindowMs,
          });
          continue;
        }

        // Check limits
        if (
          this.agentManager.getTotalAgentCount() >= this.config.maxTotalAgents
        ) {
          logger.warn("Total agent limit reached, skipping spawn", { agentId });
          break;
        }

        if (existingAgents.length >= this.config.maxAgentsPerRoom) {
          logger.warn("Per-room agent limit reached, skipping spawn", {
            agentId,
            roomName,
          });
          break;
        }

        // Admission control: leave room for JVB, Jibri and the agents
        // already running instead of letting the VM swap or OOM.
        const availableMb = this.memoryProbe();
        if (
          availableMb - this.config.agentMemoryEstimateMb <
          this.config.minFreeMemoryMb
        ) {
          logger.warn("Not enough free memory to spawn agent, will retry", {
            agentId,
            availableMb,
            agentMemoryEstimateMb: this.config.agentMemoryEstimateMb,
            minFreeMemoryMb: this.config.minFreeMemoryMb,
          });
          this.deferSpawnEvaluation(roomName, MEMORY_RETRY_MS);
          break;
        }

        // Spawn the agent
        logger.info("Spawning agent for language", { roomName, language });
        try {
          await this.agentManager.spawnAgent(roomName, language, Array.from(languages));
          this.spawnCooldowns.set(roomName, Date.now());
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error);
          logger.error("Failed to spawn agent", { agentId, error: errMsg });
        }
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      logger.error("Error in evaluateSpawn", { roomName, error: errMsg });
    }
  }

  /**
   * Evaluate whether to terminate agents for a room.
   * Called on occupant-left events and when spawn conditions are not met.
   */
  private async evaluateTermination(roomName: string): Promise<void> {
    try {
      const languages = this.tracker.getRoomLanguages(roomName);
      const speakers = this.tracker.getLanguageSpeakerCount(roomName);
      const existingAgents = this.agentManager.getAgentsForRoom(roomName);

      logger.debug("Evaluating termination", {
        roomName,
        languages: Array.from(languages),
        speakers,
        existingAgents: existingAgents.length,
      });

      for (const agent of existingAgents) {
        const shouldTerminate = this.shouldHaveNoAgents(
          speakers,
          languages,
          agent.language,
        );

        if (shouldTerminate) {
          this.scheduleTermination(agent.id, roomName);
        } else {
          // Conditions restored — cancel pending termination
          this.cancelTermination(agent.id);
        }
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      logger.error("Error in evaluateTermination", { roomName, error: errMsg });
    }
  }

  /**
   * Handle room destruction — immediate kill all agents (no grace period).
   */
  private async onRoomDestroyed(roomName: string): Promise<void> {
    logger.info("Room destroyed, killing all agents", { roomName });

    // Cancel any pending termination/respawn timers for this room
    for (const timers of [this.terminationTimers, this.respawnTimers]) {
      for (const [agentId, timer] of timers.entries()) {
        if (agentId.startsWith(`${roomName}:`)) {
          clearTimeout(timer);
          timers.delete(agentId);
        }
      }
    }
    const deferred = this.deferredSpawns.get(roomName);
    if (deferred) {
      clearTimeout(deferred);
      this.deferredSpawns.delete(roomName);
    }
    this.spawnCooldowns.delete(roomName);

    await this.agentManager.killAllAgentsForRoom(roomName);
  }

  /**
   * Schedule agent termination after grace period.
   */
  private scheduleTermination(agentId: string, roomName: string): void {
    // Don't schedule if already scheduled
    if (this.terminationTimers.has(agentId)) {
      return;
    }

    logger.info("Scheduling agent termination", {
      agentId,
      graceMs: this.config.terminationGraceMs,
    });

    const timer = setTimeout(async () => {
      this.terminationTimers.delete(agentId);

      // Re-check conditions before actually killing
      const languages = this.tracker.getRoomLanguages(roomName);
      const speakers = this.tracker.getLanguageSpeakerCount(roomName);

      const agent = this.agentManager.getAgent(agentId);
      if (!agent || !this.agentManager.isActiveAgent(agent)) return;

      const stillShouldTerminate = this.shouldHaveNoAgents(
        speakers,
        languages,
        agent.language,
      );

      if (stillShouldTerminate) {
        logger.info("Terminating agent after grace period", { agentId });
        await this.agentManager.killAgent(agentId, "requested");
      } else {
        logger.info("Termination cancelled — conditions restored", { agentId });
      }
    }, this.config.terminationGraceMs);

    this.terminationTimers.set(agentId, timer);
  }

  /**
   * Returns true if conditions require no agents in the room
   * (fewer than 2 people with a language, or fewer than 2 languages).
   * If agentLanguage is provided, also checks whether that specific
   * language is still spoken by any participant.
   */
  private shouldHaveNoAgents(
    speakers: number,
    languages: Set<string>,
    agentLanguage?: string,
  ): boolean {
    if (speakers < 2 || languages.size < 2) {
      return true;
    }
    if (agentLanguage && !languages.has(agentLanguage)) {
      return true;
    }
    return false;
  }

  /**
   * Cancel a pending termination.
   */
  private cancelTermination(agentId: string): void {
    const timer = this.terminationTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.terminationTimers.delete(agentId);
      logger.debug("Termination cancelled", { agentId });
    }
  }
  /**
   * Re-runs evaluateSpawn for a room after delayMs. Keeps the earliest
   * pending timer when called again.
   */
  private deferSpawnEvaluation(roomName: string, delayMs: number): void {
    if (this.deferredSpawns.has(roomName)) return;
    const timer = setTimeout(() => {
      this.deferredSpawns.delete(roomName);
      this.withRoomLock(roomName, () => this.evaluateSpawn(roomName)).catch(
        (err) =>
          logger.error("Unhandled error in deferred spawn evaluation", {
            roomName,
            error: String(err),
          }),
      );
    }, Math.max(0, delayMs));
    this.deferredSpawns.set(roomName, timer);
  }

  /**
   * An agent exited. If the orchestrator did not plan it (crash, kicked from
   * the meeting, startup timeout, unhealthy), spawn it again after a
   * backoff, unless it keeps dying within restartWindowMs.
   */
  private onAgentExited(event: AgentExitedEvent): void {
    if (event.planned) return;

    const now = Date.now();
    const exits = this.recentUnplannedExits(event.agentId, now);
    exits.push(now);
    this.unplannedExits.set(event.agentId, exits);

    if (exits.length > this.config.maxRestartsPerWindow) {
      logger.error("Agent keeps exiting, giving up until the window passes", {
        agentId: event.agentId,
        code: event.code,
        signal: event.signal,
        stopReason: event.stopReason,
        exits: exits.length,
        windowMs: this.config.restartWindowMs,
      });
      return;
    }

    const delayMs = Math.min(
      this.config.respawnBaseDelayMs * 2 ** (exits.length - 1),
      this.config.respawnMaxDelayMs,
    );
    logger.warn("Agent exited unexpectedly, respawning", {
      agentId: event.agentId,
      code: event.code,
      signal: event.signal,
      stopReason: event.stopReason,
      attempt: exits.length,
      delayMs,
    });

    const existing = this.respawnTimers.get(event.agentId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.respawnTimers.delete(event.agentId);
      this.withRoomLock(event.roomName, () =>
        this.evaluateSpawn(event.roomName),
      ).catch((err) =>
        logger.error("Unhandled error in respawn evaluation", {
          agentId: event.agentId,
          error: String(err),
        }),
      );
    }, delayMs);
    this.respawnTimers.set(event.agentId, timer);
  }

  private recentUnplannedExits(agentId: string, now = Date.now()): number[] {
    const windowStart = now - this.config.restartWindowMs;
    return (this.unplannedExits.get(agentId) || []).filter(
      (t) => t > windowStart,
    );
  }

  private isCrashLooping(agentId: string): boolean {
    return (
      this.recentUnplannedExits(agentId).length >
      this.config.maxRestartsPerWindow
    );
  }

  /** Pending timers and crash-looping agents, for /api/status. */
  getDiagnostics(): Record<string, unknown> {
    return {
      deferredRooms: Array.from(this.deferredSpawns.keys()),
      pendingRespawns: Array.from(this.respawnTimers.keys()),
      pendingTerminations: Array.from(this.terminationTimers.keys()),
      crashLooping: Array.from(this.unplannedExits.keys()).filter((id) =>
        this.isCrashLooping(id),
      ),
    };
  }
}
