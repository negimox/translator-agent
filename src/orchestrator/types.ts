/**
 * Orchestrator type definitions (Phase 7)
 */

/** Agent lifecycle states */
export type AgentState =
  | "spawning"
  | "running"
  | "stopping"
  | "stopped"
  | "failed";

/**
 * What an occupant is, judged from its JID and display name.
 * - participant: a person (or anything we can't tell apart from one)
 * - agent: one of our translator bots
 * - recorder: Jibri or another hidden service client (recorder./hidden. domains)
 */
export type ParticipantKind = "participant" | "agent" | "recorder";

/** Tracked participant in a conference room */
export interface TrackedParticipant {
  occupantJid: string;
  displayName?: string;
  spokenLanguage: string | null;
  joinedAt: number;
  kind: ParticipantKind;
}

/** Tracked conference room */
export interface TrackedRoom {
  roomName: string;
  roomJid: string;
  isBreakout: boolean;
  createdAt: number;
  participants: Map<string, TrackedParticipant>; // keyed by occupant_jid
}

/** Tracked translator agent */
export interface TrackedAgent {
  id: string; // `${roomName}:${language}`
  roomName: string;
  language: string;
  state: AgentState;
  pid: number | null;
  botPagePort: number;
  healthPort: number;
  spawnedAt: number;
  restartCount: number;
  lastHealthCheck: number | null;
  consecutiveHealthFailures: number;
  /**
   * Why the orchestrator stopped this agent, set before it is killed.
   * Unset when the process exits on its own (a crash or a dropped meeting).
   */
  stopReason?: AgentStopReason;
}

/**
 * Why the orchestrator stopped an agent. Only "requested" (not needed any
 * more) and "restart" (the watchdog replaces it) are planned exits; the others
 * mean the room still needs a translator, so the agent is spawned again.
 */
export type AgentStopReason =
  | "requested"
  | "restart"
  | "startup-timeout"
  | "unhealthy";

/** Payload of AgentManager's "agent-exited" event. */
export interface AgentExitedEvent {
  agentId: string;
  roomName: string;
  language: string;
  code: number | null;
  signal: string | null;
  /** True when the orchestrator meant to stop it and no replacement is due. */
  planned: boolean;
  stopReason?: AgentStopReason;
}

/** Webhook event payloads from Prosody event_sync */
export interface RoomCreatedEvent {
  event_name: "muc-room-created";
  room_name: string;
  room_jid: string;
  is_breakout: boolean;
  created_at: number;
}

export interface RoomDestroyedEvent {
  event_name: "muc-room-destroyed";
  room_name: string;
  room_jid: string;
  is_breakout: boolean;
  created_at: number;
  destroyed_at: number;
  all_occupants: Array<{
    occupant_jid: string;
    name?: string;
    email?: string;
    id?: string;
    joined_at: number;
    left_at: number;
  }>;
}

export interface OccupantJoinedEvent {
  event_name: "muc-occupant-joined";
  room_name: string;
  room_jid: string;
  is_breakout: boolean;
  active_occupants_count: number;
  occupant: {
    occupant_jid: string;
    name?: string;
    email?: string;
    id?: string;
    joined_at: number;
    /** Display name from the join presence (newer event_sync only). */
    nick?: string;
    /** spokenLanguage from the join presence (newer event_sync only). */
    spoken_language?: string | null;
  };
}

export interface OccupantLeftEvent {
  event_name: "muc-occupant-left";
  room_name: string;
  room_jid: string;
  is_breakout: boolean;
  active_occupants_count: number;
  occupant: {
    occupant_jid: string;
    name?: string;
    email?: string;
    id?: string;
    joined_at: number;
    left_at: number;
  };
}

export interface OccupantLanguageChangedEvent {
  event_name: "muc-occupant-language-changed";
  room_name: string;
  room_jid: string;
  is_breakout: boolean;
  occupant: {
    occupant_jid: string;
    name: string;
    spoken_language: string;
  };
}

export type WebhookEvent =
  | RoomCreatedEvent
  | RoomDestroyedEvent
  | OccupantJoinedEvent
  | OccupantLeftEvent
  | OccupantLanguageChangedEvent;

/** IPC messages between orchestrator and child agents */
export interface RateLimitUpdateMessage {
  type: "rate-limit-update";
  capacity: number;
  refillRate: number;
}

export interface MetricsMessage {
  type: "metrics";
  pipelineMetrics: Record<string, unknown>;
}

export interface AgentReadyMessage {
  type: "agent-ready";
}

/**
 * speakerId prefix for segments of the legacy engine, which hears everyone
 * mixed into one stream: "mixed:<source language>". Speakers are told apart
 * only by language, so utterances in different languages are never merged.
 */
export const MIXED_SPEAKER_PREFIX = "mixed:";

/** A translated segment, sent by an agent for the meeting transcript. */
export interface TranscriptSegmentMessage {
  type: "transcript-segment";
  targetLanguage: string;
  /**
   * Endpoint ID of the speaker (first 8 chars of an anonymous JID node), or
   * MIXED_SPEAKER_PREFIX + language on the legacy engine.
   */
  speakerId: string;
  segmentId: string;
  sourceLanguage: string | null;
  source: string;
  target: string;
  speechStartMs: number | null;
  sttCommitMs: number | null;
  sentAt: number;
}

/** AgentManager "agent-transcript" event: the IPC message plus its agent. */
export interface AgentTranscriptEvent
  extends Omit<TranscriptSegmentMessage, "type"> {
  agentId: string;
  roomName: string;
}

export type IPCMessage =
  | RateLimitUpdateMessage
  | MetricsMessage
  | AgentReadyMessage
  | TranscriptSegmentMessage;
