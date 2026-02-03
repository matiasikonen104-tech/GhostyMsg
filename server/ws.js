// server/ws.js
// WebSocket router + hardening (no DB, no disk, no history)

import { WebSocketServer } from "ws";
import {
  state,
  ensureRoom,
  joinRoom,
  leaveRoom,
  broadcastRoom,
  startCleanupLoop,
} from "./rooms.js";

// -------------------------
// Config (Phase 3 hardening)
// -------------------------
const WS_PATH = "/ws";
const MAX_IN_BYTES = 16 * 1024; // 16KB
const DEFAULT_TTL_MS = 30 * 60 * 1000;

// Per-socket token-bucket limits
const LIMITS = {
  roomsGet: { rate: 0.3, burst: 2 },       // ~1 per 3s
  join: { rate: 0.2, burst: 2 },           // ~2 per 10s
  say: { rate: 4, burst: 10 },             // chat spam protection
  whisperKnock: { rate: 0.2, burst: 2 },   // ~2 per 10s
  whisperAccept: { rate: 0.2, burst: 2 },
  whisperSay: { rate: 6, burst: 12 },
  whisperEnd: { rate: 1, burst: 3 },
};

// Safe counters (no content logging)
const metrics = {
  clients: 0,
  throttled: 0,
  badJson: 0,
  tooBig: 0,
  invalidSchema: 0,
  unknownType: 0,
};

// Start TTL cleanup once
let cleanupStarted = false;

// roomId -> Map(ghostId -> ws)
const ghostsByRoom = new Map();

// pending: `${roomId}|${from}|${to}` -> timestamp
const whisperPending = new Map();

// active: `${roomId}|${a}|${b}` where a<b
const whisperActive = new Set();

// -------------------------
// Helpers
// -------------------------
function nowMs() {
  return Date.now();
}

function clampStr(s, max) {
  s = String(s ?? "");
  if (s.length > max) s = s.slice(0, max);
  return s;
}

function isObj(x) {
  return x && typeof x === "object" && !Array.isArray(x);
}

function safeSend(ws, obj) {
  if (!ws || ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify(obj));
  } catch {}
}

function broadcastAll(wss, obj) {
  const data = JSON.stringify(obj);
  for (const ws of wss.clients) {
    if (ws.readyState === 1) {
      try {
        ws.send(data);
      } catch {}
    }
  }
}

function roomSummary(room) {
  return {
    id: room.id,
    name: room.name,
    hereNow: room.hereNow,
    expiresAt: room.expiresAt,
    createdAt: room.createdAt,
  };
}

function bumpTTL(roomId, ttlMs = DEFAULT_TTL_MS) {
  const room = state.rooms.get(roomId);
  if (!room) return;
  const target = nowMs() + (Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_TTL_MS);
  if (!Number.isFinite(room.expiresAt) || room.expiresAt < target) {
    room.expiresAt = target;
  }
}

function getGhostMap(roomId) {
  let m = ghostsByRoom.get(roomId);
  if (!m) {
    m = new Map();
    ghostsByRoom.set(roomId, m);
  }
  return m;
}

function normalizeGhostId(raw) {
  const s = clampStr(raw, 32).trim();
  if (!s || s.length < 3) return "";
  return s;
}

function pairKey(roomId, a, b) {
  const x = String(a);
  const y = String(b);
  return x < y ? `${roomId}|${x}|${y}` : `${roomId}|${y}|${x}`;
}

function pendingKey(roomId, from, to) {
  return `${roomId}|${from}|${to}`;
}

// Token bucket per ws per op
function bucketConsume(ws, op, ratePerSec, burst) {
  if (!ws._buckets) ws._buckets = new Map();

  const now = nowMs();
  const b = ws._buckets.get(op) || { tokens: burst, last: now };

  const dt = Math.max(0, (now - b.last) / 1000);
  b.tokens = Math.min(burst, b.tokens + dt * ratePerSec);
  b.last = now;

  if (b.tokens < 1) {
    ws._buckets.set(op, b);
    return false;
  }

  b.tokens -= 1;
  ws._buckets.set(op, b);
  return true;
}

function enforceRate(ws, t) {
  const lim = LIMITS[t];
  if (!lim) return true;
  const ok = bucketConsume(ws, t, lim.rate, lim.burst);
  if (!ok) metrics.throttled++;
  return ok;
}

function validRoomId(roomId) {
  const s = clampStr(roomId, 64).trim();
  return s ? s : "";
}

function validText(text, maxLen = 800) {
  const s = clampStr(text, maxLen);
  return s.trim() ? s : "";
}

function leaveCurrentRoom(ws, wss) {
  const roomId = ws._roomId;
  const ghostId = ws._ghostId;

  if (roomId) {
    // remove from rooms module
    leaveRoom(ws);

    // remove from ghost map
    const gmap = ghostsByRoom.get(roomId);
    if (gmap && ghostId) gmap.delete(ghostId);
    if (gmap && gmap.size === 0) ghostsByRoom.delete(roomId);

    // broadcast updated directory state
    const room = state.rooms.get(roomId);
    if (room) {
      broadcastAll(wss, { t: "roomUpsert", room: roomSummary(room) });
    } else {
      broadcastAll(wss, { t: "roomRemove", roomId });
    }
  }

  ws._roomId = null;
}

// -------------------------
// Main export
// -------------------------
export function setupWS(httpServer, opts = {}) {
  const path = opts.path || WS_PATH;

  const wss = new WebSocketServer({ server: httpServer, path });

  if (!cleanupStarted) {
    cleanupStarted = true;
    startCleanupLoop();

    // safe periodic counters log (no content)
    setInterval(() => {
      // eslint-disable-next-line no-console
      console.log(
        `[WS] clients=${metrics.clients} rooms=${state.rooms.size} ` +
          `throttled=${metrics.throttled} badJson=${metrics.badJson} tooBig=${metrics.tooBig} ` +
          `invalidSchema=${metrics.invalidSchema} unknownType=${metrics.unknownType}`
      );
    }, 30000);
  }

  wss.on("connection", (ws) => {
    metrics.clients++;

    ws._roomId = null;
    ws._ghostId = "";
    ws._buckets = new Map();

    // Initial directory dump
    safeSend(ws, {
      t: "rooms",
      rooms: Array.from(state.rooms.values()).map(roomSummary),
    });

    ws.on("message", (data) => {
      // 1) size cap
      const bytes =
        typeof data === "string" ? Buffer.byteLength(data) : data?.length ?? 0;

      if (bytes > MAX_IN_BYTES) {
        metrics.tooBig++;
        try {
          ws.close(1009, "Message too big");
        } catch {}
        return;
      }

      // 2) parse JSON
      let msg;
      try {
        const str = typeof data === "string" ? data : data.toString("utf8");
        msg = JSON.parse(str);
      } catch {
        metrics.badJson++;
        try {
          ws.close(1007, "Invalid JSON");
        } catch {}
        return;
      }

      // 3) base shape
      if (!isObj(msg) || typeof msg.t !== "string") {
        metrics.invalidSchema++;
        return;
      }

      const t = msg.t;

      // 4) unknown type policy: ignore
      const known = new Set([
        "roomsGet",
        "join",
        "leave",
        "say",
        "whisperKnock",
        "whisperAccept",
        "whisperSay",
        "whisperEnd",
      ]);
      if (!known.has(t)) {
        metrics.unknownType++;
        return;
      }

      // 5) rate limit
      if (!enforceRate(ws, t)) return;

      // 6) dispatch
      if (t === "roomsGet") {
        safeSend(ws, {
          t: "rooms",
          rooms: Array.from(state.rooms.values()).map(roomSummary),
        });
        return;
      }

      if (t === "leave") {
        leaveCurrentRoom(ws, wss);
        return;
      }

      if (t === "join") {
        const roomId = validRoomId(msg.roomId || msg.id);
        const ghostId = normalizeGhostId(msg.me || msg.ghostId || msg.from);
        if (!roomId || !ghostId) {
          metrics.invalidSchema++;
          return;
        }

        // leave old room first (prevents cross-room leak)
        leaveCurrentRoom(ws, wss);

        // ensure/create room
        const room = ensureRoom({
          id: roomId,
          name: msg.name || roomId,
          ttlMs: msg.ttlMs || DEFAULT_TTL_MS,
        });
        if (!room) {
          metrics.invalidSchema++;
          return;
        }

        // join
        const joined = joinRoom(room.id, ws);
        if (!joined) {
          metrics.invalidSchema++;
          return;
        }

        ws._ghostId = ghostId;

        // register ghost mapping for whisper routing
        getGhostMap(room.id).set(ghostId, ws);

        bumpTTL(room.id, msg.ttlMs || DEFAULT_TTL_MS);

        // ack
        safeSend(ws, {
          t: "joined",
          roomId: room.id,
          me: ghostId,
          room: roomSummary(room),
        });

        // broadcast directory upsert
        broadcastAll(wss, { t: "roomUpsert", room: roomSummary(room) });
        return;
      }

      if (t === "say") {
        const roomId = ws._roomId;
        if (!roomId) return;

        const text = validText(msg.text, 800);
        if (!text) {
          metrics.invalidSchema++;
          return;
        }

        bumpTTL(roomId, DEFAULT_TTL_MS);

        broadcastRoom(roomId, {
          t: "say",
          roomId,
          from: ws._ghostId || "ghost",
          text,
          ts: nowMs(),
        });
        return;
      }

      // ---- Whisper v1 (plaintext relay) ----
      if (t === "whisperKnock") {
        const roomId = ws._roomId;
        const from = ws._ghostId;
        if (!roomId || !from) return;

        const to = normalizeGhostId(msg.to);
        if (!to || to === from) {
          metrics.invalidSchema++;
          return;
        }

        const target = ghostsByRoom.get(roomId)?.get(to);
        if (!target) return;

        bumpTTL(roomId, DEFAULT_TTL_MS);

        whisperPending.set(pendingKey(roomId, from, to), nowMs());
        safeSend(target, { t: "whisperIncoming", from });
        return;
      }

      if (t === "whisperAccept") {
        const roomId = ws._roomId;
        const accepter = ws._ghostId;
        if (!roomId || !accepter) return;

        const from = normalizeGhostId(msg.from);
        if (!from || from === accepter) {
          metrics.invalidSchema++;
          return;
        }

        const pk = pendingKey(roomId, from, accepter);
        if (!whisperPending.has(pk)) return; // no pending request

        whisperPending.delete(pk);

        const requester = ghostsByRoom.get(roomId)?.get(from);
        if (!requester) return;

        bumpTTL(roomId, DEFAULT_TTL_MS);

        whisperActive.add(pairKey(roomId, from, accepter));

        safeSend(requester, { t: "whisperAccept", from: accepter });
        safeSend(ws, { t: "whisperAccept", from });
        return;
      }

      if (t === "whisperSay") {
        const roomId = ws._roomId;
        const from = ws._ghostId;
        if (!roomId || !from) return;

        const to = normalizeGhostId(msg.to);
        const text = validText(msg.text, 800);
        if (!to || !text) {
          metrics.invalidSchema++;
          return;
        }

        if (!whisperActive.has(pairKey(roomId, from, to))) return;

        const target = ghostsByRoom.get(roomId)?.get(to);
        if (!target) return;

        bumpTTL(roomId, DEFAULT_TTL_MS);

        safeSend(target, {
          t: "whisperSay",
          from,
          to,
          text,
          ts: nowMs(),
        });
        return;
      }

      if (t === "whisperEnd") {
        const roomId = ws._roomId;
        const from = ws._ghostId;
        if (!roomId || !from) return;

        const withId = normalizeGhostId(msg.with || msg.to);
        if (!withId) {
          metrics.invalidSchema++;
          return;
        }

        whisperActive.delete(pairKey(roomId, from, withId));

        const other = ghostsByRoom.get(roomId)?.get(withId);

        safeSend(ws, { t: "whisperEnd", with: withId });
        safeSend(other, { t: "whisperEnd", with: from });
      }
    });

    ws.on("close", () => {
      metrics.clients = Math.max(0, metrics.clients - 1);

      // capture before leaveCurrentRoom clears it
      const roomId = ws._roomId;
      const gid = ws._ghostId;

      leaveCurrentRoom(ws, wss);

      // best-effort cleanup pending entries for this ghost
      if (roomId && gid) {
        for (const k of whisperPending.keys()) {
          if (k.startsWith(`${roomId}|${gid}|`) || k.includes(`|${gid}`)) {
            whisperPending.delete(k);
          }
        }
      }
    });

    ws.on("error", () => {
      // ignore ephemeral errors
    });
  });

  return wss;
}

export default setupWS;
