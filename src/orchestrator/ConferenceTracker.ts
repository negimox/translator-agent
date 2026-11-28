/**
 * Conference Tracker (Phase 7)
 *
 * Tracks rooms, participants, and their spoken languages based on
 * webhook events from Prosody's mod_event_sync_component.
 */

import { EventEmitter } from "events";
import { createLogger } from "../logger";
import {
  ParticipantKind,
  TrackedRoom,
  TrackedParticipant,
  RoomCreatedEvent,
  RoomDestroyedEvent,
  OccupantJoinedEvent,
  OccupantLeftEvent,
  OccupantLanguageChangedEvent,
} from "./types";

const logger = createLogger("ConferenceTracker");

/**
 * event_sync sends Prosody's os.time(): whole seconds since the epoch. The
 * orchestrator works in milliseconds. Values that are already milliseconds
 * (above 1e11, i.e. after 1973) are kept.
 */
export function prosodyTimeMs(t: number | null | undefined): number | undefined {
  if (typeof t !== "number" || !Number.isFinite(t) || t <= 0) return undefined;
  return t < 1e11 ? t * 1000 : t;
}

export interface ConferenceTrackerOptions {
  /** Display-name prefix of our translator bots (default "translator-"). */
  agentDisplayNamePrefix?: string;
  /**
   * JID domain prefixes of service clients that are not people: Jibri joins
   * from the recorder/hidden domain, Jigasi transcribers from the hidden one.
   */
  serviceDomainPrefixes?: string[];
}

const DEFAULT_SERVICE_DOMAIN_PREFIXES = ["recorder.", "hidden."];

/** Domain part of a JID ("node@domain/resource" -> "domain"). */
function jidDomain(jid: string): string {
  const at = jid.indexOf("@");
  const rest = at >= 0 ? jid.slice(at + 1) : jid;
  const slash = rest.indexOf("/");
  return slash >= 0 ? rest.slice(0, slash) : rest;
}

export class ConferenceTracker extends EventEmitter {
  private rooms: Map<string, TrackedRoom> = new Map();
  private agentPrefix: string;
  private servicePrefixes: string[];

  constructor(options: ConferenceTrackerOptions = {}) {
    super();
    this.agentPrefix = options.agentDisplayNamePrefix || "translator-";
    this.servicePrefixes =
      options.serviceDomainPrefixes && options.serviceDomainPrefixes.length > 0
        ? options.serviceDomainPrefixes
        : DEFAULT_SERVICE_DOMAIN_PREFIXES;
    logger.info("ConferenceTracker initialized");
  }

  /** Classifies an occupant from its real JID and display name. */
  classify(occupantJid: string, displayName?: string): ParticipantKind {
    const domain = jidDomain(occupantJid);
    if (this.servicePrefixes.some((p) => domain.startsWith(p))) {
      return "recorder";
    }
    if (displayName && displayName.startsWith(this.agentPrefix)) {
      return "agent";
    }
    return "participant";
  }

  /**
   * Handle room creation.
   */
  onRoomCreated(event: RoomCreatedEvent): void {
    const { room_name, room_jid, is_breakout, created_at } = event;

    if (this.rooms.has(room_name)) {
      logger.warn(
        "Room already tracked, ignoring duplicate room-created event",
        { roomName: room_name },
      );
      return; // preserve existing participant state
    }

    const room: TrackedRoom = {
      roomName: room_name,
      roomJid: room_jid,
      isBreakout: is_breakout || false,
      createdAt: prosodyTimeMs(created_at) ?? Date.now(),
      participants: new Map(),
    };

    this.rooms.set(room_name, room);
    logger.info("Room created", { roomName: room_name, roomJid: room_jid });
  }

  /**
   * Handle room destruction.
   */
  onRoomDestroyed(event: RoomDestroyedEvent): void {
    const { room_name } = event;
    this.rooms.delete(room_name);
    logger.info("Room destroyed", { roomName: room_name });
    this.emit("room-destroyed", { roomName: room_name });
  }

  /**
   * Handle occupant joining.
   */
  onOccupantJoined(event: OccupantJoinedEvent): void {
    const { room_name, occupant } = event;

    const room = this.ensureRoom(
      room_name,
      event.room_jid,
      event.is_breakout || false,
    );

    // Prosody broadcasts the join presence (which carries spokenLanguage)
    // before it fires muc-occupant-joined, and event_sync posts each event as
    // its own HTTP request, so the language event often arrives first. Merge
    // into what we already know instead of overwriting it.
    const existing = room.participants.get(occupant.occupant_jid);
    const displayName = occupant.nick || occupant.name || existing?.displayName;
    const participant: TrackedParticipant = {
      occupantJid: occupant.occupant_jid,
      displayName,
      spokenLanguage:
        occupant.spoken_language || existing?.spokenLanguage || null,
      joinedAt: prosodyTimeMs(occupant.joined_at) ?? existing?.joinedAt ?? Date.now(),
      kind: this.classify(occupant.occupant_jid, displayName),
    };

    room.participants.set(occupant.occupant_jid, participant);
    logger.info("Occupant joined", {
      roomName: room_name,
      occupantJid: occupant.occupant_jid,
      kind: participant.kind,
      spokenLanguage: participant.spokenLanguage,
      participantCount: room.participants.size,
    });

    if (participant.kind === "recorder") {
      this.emit("recorder-joined", {
        roomName: room_name,
        occupantJid: occupant.occupant_jid,
        joinedAt: participant.joinedAt,
      });
    }

    this.emit("spawn-evaluation-needed", { roomName: room_name });
  }

  /**
   * Handle occupant leaving.
   */
  onOccupantLeft(event: OccupantLeftEvent): void {
    const { room_name, occupant } = event;

    const room = this.rooms.get(room_name);
    if (!room) {
      logger.warn("Room not found for occupant leave", { roomName: room_name });
      return;
    }

    const leaving = room.participants.get(occupant.occupant_jid);
    room.participants.delete(occupant.occupant_jid);
    if (leaving?.kind === "recorder") {
      this.emit("recorder-left", {
        roomName: room_name,
        occupantJid: occupant.occupant_jid,
        leftAt: prosodyTimeMs(occupant.left_at) ?? Date.now(),
      });
    }
    logger.info("Occupant left", {
      roomName: room_name,
      occupantJid: occupant.occupant_jid,
      participantCount: room.participants.size,
    });

    this.emit("termination-evaluation-needed", { roomName: room_name });
  }

  /**
   * Handle occupant language change. This is the primary trigger for spawn decisions.
   */
  onLanguageChanged(event: OccupantLanguageChangedEvent): void {
    const { room_name, occupant } = event;

    const room = this.ensureRoom(
      room_name,
      event.room_jid,
      event.is_breakout || false,
    );

    let participant = room.participants.get(occupant.occupant_jid);
    if (!participant) {
      // Participant not yet tracked (missed join event)
      // The language event can arrive before the join event (see
      // onOccupantJoined); the join will merge into this entry.
      participant = {
        occupantJid: occupant.occupant_jid,
        displayName: occupant.name,
        spokenLanguage: null,
        joinedAt: Date.now(),
        kind: this.classify(occupant.occupant_jid, occupant.name),
      };
      room.participants.set(occupant.occupant_jid, participant);
    }

    const previousLanguage = participant.spokenLanguage;
    participant.spokenLanguage = occupant.spoken_language;
    if (occupant.name) {
      participant.displayName = occupant.name;
      participant.kind = this.classify(occupant.occupant_jid, occupant.name);
    }

    logger.info("Occupant language changed", {
      roomName: room_name,
      occupantJid: occupant.occupant_jid,
      previousLanguage,
      newLanguage: occupant.spoken_language,
    });

    this.emit("spawn-evaluation-needed", { roomName: room_name });

    // Also evaluate termination — the previous language may now be orphaned
    // (no participant speaks it), so stale agents should be cleaned up.
    this.emit("termination-evaluation-needed", { roomName: room_name });
  }

  /**
   * Ensures a room exists in the tracker. If not found, auto-creates it.
   * Handles cases where webhook events arrive for rooms we missed the
   * room-created event for (e.g., orchestrator restart while conferences are active).
   */
  private ensureRoom(
    roomName: string,
    roomJid: string,
    isBreakout: boolean,
  ): TrackedRoom {
    let room = this.rooms.get(roomName);
    if (!room) {
      logger.warn("Room not found, auto-creating", { roomName });
      room = {
        roomName,
        roomJid,
        isBreakout,
        createdAt: Date.now(),
        participants: new Map(),
      };
      this.rooms.set(roomName, room);
    }
    return room;
  }

  /**
   * Get a tracked room by name.
   */
  getRoom(roomName: string): TrackedRoom | undefined {
    return this.rooms.get(roomName);
  }

  /**
   * Get unique spoken languages in a room (excluding null/empty).
   */
  getRoomLanguages(roomName: string): Set<string> {
    const room = this.rooms.get(roomName);
    if (!room) return new Set();

    const languages = new Set<string>();
    for (const participant of room.participants.values()) {
      if (participant.kind === "participant" && participant.spokenLanguage) {
        languages.add(participant.spokenLanguage);
      }
    }
    return languages;
  }

  /**
   * Number of people in the room who have picked a spoken language. These
   * are the only occupants a translator can serve; bots, recorders and people
   * still on the language dialog are left out. Use this instead of
   * "participants minus agents", which counts an agent before it has joined.
   */
  getLanguageSpeakerCount(roomName: string): number {
    const room = this.rooms.get(roomName);
    if (!room) return 0;
    let count = 0;
    for (const participant of room.participants.values()) {
      if (participant.kind === "participant" && participant.spokenLanguage) {
        count++;
      }
    }
    return count;
  }

  /** The recorder (Jibri) occupant in the room, if one is there. */
  getRecorder(roomName: string): TrackedParticipant | undefined {
    const room = this.rooms.get(roomName);
    if (!room) return undefined;
    for (const participant of room.participants.values()) {
      if (participant.kind === "recorder") return participant;
    }
    return undefined;
  }

  /**
   * Display name and language of the participant with this endpoint ID.
   * Anonymous lib-jitsi-meet clients use the first 8 characters of their
   * JID's node as the endpoint ID, which is what agents report as speakerId.
   */
  findByEndpointId(
    roomName: string,
    endpointId: string,
  ): TrackedParticipant | undefined {
    const room = this.rooms.get(roomName);
    if (!room || !endpointId) return undefined;
    const id = endpointId.toLowerCase();
    for (const participant of room.participants.values()) {
      const node = participant.occupantJid.split("@")[0].toLowerCase();
      if (node.slice(0, 8) === id || node === id) return participant;
    }
    return undefined;
  }

  /**
   * Get the total participant count for a room.
   */
  getParticipantCount(roomName: string): number {
    const room = this.rooms.get(roomName);
    return room ? room.participants.size : 0;
  }

  /**
   * Get all tracked rooms.
   */
  getAllRooms(): TrackedRoom[] {
    return Array.from(this.rooms.values());
  }

  /**
   * Serialize all rooms to a plain object for JSON responses.
   */
  toJSON(): Record<string, unknown>[] {
    return this.getAllRooms().map((room) => ({
      roomName: room.roomName,
      roomJid: room.roomJid,
      isBreakout: room.isBreakout,
      createdAt: room.createdAt,
      participantCount: room.participants.size,
      participants: Array.from(room.participants.values()),
      languages: Array.from(this.getRoomLanguages(room.roomName)),
    }));
  }
}
