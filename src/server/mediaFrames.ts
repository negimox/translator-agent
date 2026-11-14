/**
 * Binary frame format for the browser <-> agent media socket (`/media`).
 *
 * All binary frames share a 9 byte header followed by Int16 little-endian PCM:
 *
 *   byte 0      frame type  (1 = capture, 2 = playback)
 *   bytes 1..8  ASCII participant id, right-padded with spaces (or NULs) to 8
 *               bytes. Jitsi endpoint ids are 8 hex characters. Playback frames
 *               carry no speaker, so their id is 8 spaces.
 *   bytes 9..   Int16 LE mono PCM (capture: 16 kHz, playback: 48 kHz)
 *
 * Control messages are JSON text frames and are not handled here.
 *
 * Pure module: no I/O, safe to unit test and to mirror in browser code.
 */

export const FRAME_TYPE_CAPTURE = 1;
export const FRAME_TYPE_PLAYBACK = 2;
export const FRAME_ID_BYTES = 8;
export const FRAME_HEADER_BYTES = 1 + FRAME_ID_BYTES;

export type FrameType = typeof FRAME_TYPE_CAPTURE | typeof FRAME_TYPE_PLAYBACK;

export interface DecodedFrame {
  type: FrameType;
  /** Participant id with padding removed ("" for playback frames). */
  id: string;
  /** Int16 LE PCM. A fresh, copied Buffer, so Int16Array views over it are safe. */
  pcm: Buffer;
}

/** Normalises a participant id to exactly 8 ASCII bytes (truncate / pad with spaces). */
export function packId(id: string): Buffer {
  const out = Buffer.alloc(FRAME_ID_BYTES, 0x20);
  const n = Math.min(id.length, FRAME_ID_BYTES);
  for (let i = 0; i < n; i++) {
    out[i] = id.charCodeAt(i) & 0x7f;
  }
  return out;
}

/** Inverse of packId: trims trailing spaces and NUL bytes. */
export function unpackId(bytes: Uint8Array): string {
  let end = bytes.length;
  while (end > 0 && (bytes[end - 1] === 0x20 || bytes[end - 1] === 0x00)) {
    end--;
  }
  let s = "";
  for (let i = 0; i < end; i++) {
    s += String.fromCharCode(bytes[i]);
  }
  return s;
}

/** True when `id` survives packId/unpackId unchanged (1..8 printable ASCII chars, no spaces). */
export function isValidSpeakerId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length >= 1 &&
    id.length <= FRAME_ID_BYTES &&
    /^[\x21-\x7e]+$/.test(id)
  );
}

/** Builds a binary frame. An odd trailing PCM byte is dropped. */
export function encodeFrame(
  type: FrameType,
  id: string,
  pcm: Uint8Array,
): Buffer {
  const evenLen = pcm.byteLength - (pcm.byteLength % 2);
  const out = Buffer.allocUnsafe(FRAME_HEADER_BYTES + evenLen);
  out[0] = type;
  packId(id).copy(out, 1);
  if (evenLen > 0) {
    out.set(pcm.subarray(0, evenLen), FRAME_HEADER_BYTES);
  }
  return out;
}

/**
 * Parses a binary frame. Returns null for frames that are too short or carry an
 * unknown type. An odd trailing PCM byte is dropped.
 */
export function decodeFrame(data: Uint8Array): DecodedFrame | null {
  if (data.byteLength < FRAME_HEADER_BYTES) return null;
  const type = data[0];
  if (type !== FRAME_TYPE_CAPTURE && type !== FRAME_TYPE_PLAYBACK) return null;
  const id = unpackId(data.subarray(1, FRAME_HEADER_BYTES));
  const payload = data.byteLength - FRAME_HEADER_BYTES;
  const evenLen = payload - (payload % 2);
  // Buffer.from(Uint8Array) copies into a fresh (pool aligned) buffer.
  const pcm = Buffer.from(
    data.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + evenLen),
  );
  return { type: type as FrameType, id, pcm };
}
