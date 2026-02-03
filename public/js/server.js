// server/server.js
import express from "express";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import helmet from "helmet";
import { WebSocketServer, WebSocket } from "ws";
import { createRoomsStore } from "./rooms.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// =======================
// Phase 3 — Hardening (added)
// =======================

// ---- Phase 3 Hardening constants ----
const MAX_JSON_BYTES = 8 * 1024;          // max WS message size
const MAX_TEXT_CHARS = 280;               // chat/whisper length cap
const MAX_ROOMID_CHARS = 48;
const MAX_GHOSTID_CHARS = 64;
const MAX_STRIKES = 3;                    // bad messages before close
const LOG_HEALTH_EVERY_MS = 30_000;

// Optional: cap overall in-memory pressure
const MAX_ROOMS = 2_000;
const MAX_CLIENTS_PER_ROOM = 128;

// ---- tiny type helpers ----
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const isStr = (v) => typeof v === "string";
const clampStr = (s, max) => (s.length <= max ? s : s.slice(0, max));

// Close helper with reason
function closeWS(ws, code, reason) {
  try { ws.close(code, reason); } catch {}
}

// ---- Metrics (no content logging) ----
const metrics = {
  throttled: 0,
  badJson: 0,
  tooLarge: 0,
  invalidShape: 0,
  unknownType: 0,
  binaryNotAllowed: 0,
};

function healthSnapshot(rooms) {
  let clients = 0;
  for (const r of rooms.values()) clients += (r.clients?.size || 0);
  return { rooms: rooms.size, clients };
}

function startHealthLogs(rooms) {
  setInterval(() => {
    const h = healthSnapshot(rooms);
    console.log(
      `[health] rooms=${h.rooms} clients=${h.clients} ` +
      `throttled=${metrics.throttled} badJson=${metrics.badJson} tooLarge=${metrics.tooLarge} ` +
      `invalid=${metrics.invalidShape} unknown=${metrics.unknownType} binary=${metrics.binaryNotAllowed}`
    );
  }, LOG_HEALTH_EVERY_MS).unref?.();
}

// =======================
// Config
// =======================
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const NODE_ENV = process.env.NODE_ENV || "development";
const IS_PROD = NODE_ENV === "production";

// In prod, consider setting:
// ORIGIN_ALLOWLIST="https://ghostymsg.com,https://www.ghostymsg.com"
const ORIGIN_ALLOWLIST = (process.env.ORIGIN_ALLOWLIST || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// Hard caps (Phase 3)
const LIMITS = {
  roomIdMax: MAX_ROOMID_CHARS,
  roomNameMax: 48,
  ghostIdMax: MAX_GHOSTID_CHARS,
  textMax: MAX_TEXT_CHARS,
  nickMax: 18,
  jsonMaxBytes: MAX_JSON_BYTES,

  // private room lock fields (in-memory only)
  saltMax: 80,
  pwHashMax: 80
};

// Room TTL (ephemeral)
// ✅ Updated to allow 24h max so 1h/6h/24h choices work.
const ROOM_TTL_MS = 1000 * 60 * 60 * 24; // 24h (server max)
const ROOM_TTL_MIN_MS = 30_000;          // 30s (server min)
const PENDING_TTL_MS = 1000 * 45;        // 45s for whisper knock
const HEARTBEAT_MS = 25_000;

// grace period so refresh/reconnect won't instantly kill a room
const EMPTY_GRACE_MS = 10_000;          // 10 seconds

// Languages (server-truth for directory)
const LANGS = new Set([
  "international", // default
  "es",
  "pt",
  "fr",
  "de",
  "it",
  "nl",
  "sv",
  "fi"
]);

function normLang(code) {
  const c = String(code || "").trim().toLowerCase();
  if (!c) return "international";
  if (c === "intl" || c === "int") return "international";
  if (c === "international") return "international";
  if (c === "en" || c === "english") return "international";
  if (LANGS.has(c)) return c;
  return "international";
}

// =======================
// Helpers
// =======================
function now() {
  return Date.now();
}

function safeJsonParse(str) {
  if (typeof str !== "string") return { ok: false, err: "not_string" };
  if (Buffer.byteLength(str, "utf8") > LIMITS.jsonMaxBytes) {
    return { ok: false, err: "payload_too_large" };
  }
  try {
    return { ok: true, value: JSON.parse(str) };
  } catch {
    return { ok: false, err: "invalid_json" };
  }
}

function isNonEmptyString(x) {
  return typeof x === "string" && x.trim().length > 0;
}

function capLen(s, max) {
  return typeof s === "string" && s.length <= max;
}

function safeStr(x, max) {
  return String(x ?? "").slice(0, max);
}


// Nicknames are optional, stored only in memory.
function sanitizeNick(raw) {
  if (raw == null) return "";
  let s = safeStr(raw, LIMITS.nickMax || 18).trim();
  // Allow letters/numbers/space/_-
  s = s.replace(/[^a-zA-Z0-9 _-]/g, "");
  s = s.replace(/\s+/g, " ");
  if (s.length < 3) return "";
  return s;
}

// for private room lock fields
function isSafeToken(s) {
  return typeof s === "string" && /^[a-zA-Z0-9_\-]+$/.test(s);
}
function isHex64(s) {
  return typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
}

function mkSessionId() {
  return (
    "s_" +
    Math.random().toString(36).slice(2, 10) +
    "_" +
    Math.random().toString(36).slice(2, 8)
  );
}

function wsSend(ws, obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try { ws.send(JSON.stringify(obj)); } catch {}
}

function wsBroadcastAll(wss, obj) {
  const msg = JSON.stringify(obj);
  for (const ws of wss.clients) {
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(msg); } catch {}
    }
  }
}

// Back-compat: some client code used whisperFailed
function wsWhisperFail(ws, payload) {
  wsSend(ws, { t: "whisperFail", ...payload });
  if (payload?.code) wsSend(ws, { t: "whisperFailed", reason: payload.code });
  if (payload?.reason) wsSend(ws, { t: "whisperFailed", reason: payload.reason });
}

// Simple token bucket per socket (Phase 3)
function makeLimiter({ capacity, refillPerSec }) {
  let tokens = capacity;
  let last = now();
  return {
    consume(cost = 1) {
      const t = now();
      const elapsed = Math.max(0, (t - last) / 1000);
      last = t;
      tokens = Math.min(capacity, tokens + elapsed * refillPerSec);
      if (tokens >= cost) {
        tokens -= cost;
        return true;
      }
      return false;
    }
  };
}

function clampTtlMs(ttlMsMaybe) {
  const n = Number(ttlMsMaybe);
  if (!Number.isFinite(n) || n <= 0) return ROOM_TTL_MS;
  return Math.max(ROOM_TTL_MIN_MS, Math.min(ROOM_TTL_MS, Math.floor(n)));
}

// =======================
// Rooms store (split into server/rooms.js)
// =======================
const Rooms = createRoomsStore({
  LIMITS,
  ROOM_TTL_MS,
  ROOM_TTL_MIN_MS,
  EMPTY_GRACE_MS,
  MAX_ROOMS,
  MAX_CLIENTS_PER_ROOM,
  normLang,
  safeStr,
  now,
  clampTtlMs,
  wsSend,
  wsBroadcastAll,
});

const rooms = Rooms.rooms;

// Phase 3 health logs (no content)
startHealthLogs(rooms);

// Convenience aliases (optional; keeps your code readable)
const isPublicRoomId = Rooms.isPublicRoomId;
const publicRoomSnapshot = Rooms.publicRoomSnapshot;
const broadcastRoomDirectory = Rooms.broadcastRoomDirectory;
const getOrCreateRoom = Rooms.getOrCreateRoom;
const expireRoom = Rooms.expireRoom;
const cleanupRoomsTick = Rooms.cleanupRoomsTick;
const makeUniqueGhostId = Rooms.makeUniqueGhostId;

// =======================
// Express
// =======================
const app = express();
app.disable("x-powered-by");

app.use(
  helmet({
    contentSecurityPolicy: false
  })
);

const publicDir = path.join(__dirname, "..", "public");
app.use(express.static(publicDir, { extensions: ["html"] }));
app.get("/health", (req, res) => res.json({ ok: true }));

const server = http.createServer(app);

// =======================
// WebSocket server
// =======================
const wss = new WebSocketServer({ noServer: true });

// ✅ Upgrade only for /ws (THIS IS REQUIRED)
server.on("upgrade", (req, socket, head) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }

    if (IS_PROD && ORIGIN_ALLOWLIST.length) {
      const origin = req.headers.origin || "";
      if (!ORIGIN_ALLOWLIST.includes(origin)) {
        socket.destroy();
        return;
      }
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  } catch {
    socket.destroy();
  }
});

function broadcastRoom(room, obj) {
  const msg = JSON.stringify(obj);
  for (const ws of room.sockets) {
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(msg); } catch {}
    }
  }
}

function pendingKey(from, to) {
  return `${from}->${to}`;
}

function leaveCurrentRoom(ws) {
  const { roomId, ghostId } = ws._gm || {};
  if (!roomId) return;

  const room = rooms.get(roomId);
  if (!room) {
    ws._gm.roomId = null;
    ws._gm.ghostId = null;
    return;
  }

  room.sockets.delete(ws);

  if (ghostId && room.clients.get(ghostId) === ws) {
    room.clients.delete(ghostId);

    try {
      broadcastRoom(room, { t: "presence", roomId, kind: "leave", ghostId, nick: ws._gm.nick || ghostId });
    } catch {}

    const acc = room.acceptedByGhost.get(ghostId);
    if (acc) {
      const other = acc.with;
      room.acceptedByGhost.delete(ghostId);

      const otherAcc = room.acceptedByGhost.get(other);
      if (otherAcc?.with === ghostId) room.acceptedByGhost.delete(other);

      const otherWs = room.clients.get(other);
      if (otherWs) wsSend(otherWs, { t: "whisperEnd", roomId, with: ghostId, reason: "left" });
      wsSend(ws, { t: "whisperEnd", roomId, with: other, reason: "left" });
    }

    for (const [key, handle] of room.pending) {
      if (key.startsWith(`${ghostId}->`) || key.endsWith(`->${ghostId}`)) {
        try { clearTimeout(handle); } catch {}
        room.pending.delete(key);
      }
    }
  }

  ws._gm.roomId = null;
  ws._gm.ghostId = null;

  if (isPublicRoomId(roomId)) {
    if (room.clients.size === 0 && room.sockets.size === 0) {
      if (!room.emptyTimer) {
        room.emptyTimer = setTimeout(() => {
          const cur = rooms.get(roomId);
          if (!cur) return;
          cur.emptyTimer = null;
          if (cur.clients.size === 0 && cur.sockets.size === 0) {
            expireRoom(roomId, wss, "empty");
          }
        }, EMPTY_GRACE_MS);
      }
      broadcastRoomDirectory(wss);
    } else {
      wsBroadcastAll(wss, { t: "roomUpsert", room: publicRoomSnapshot(roomId, room) });
      broadcastRoomDirectory(wss);
    }
  }
}

function validateJoin(msg) {
  if (!msg || msg.t !== "join") return { ok: false, err: "bad_type" };
  const { roomId, ghostId } = msg;

  if (!isNonEmptyString(roomId) || !capLen(roomId, LIMITS.roomIdMax)) return { ok: false, err: "bad_roomId" };
  if (!isNonEmptyString(ghostId) || !capLen(ghostId, LIMITS.ghostIdMax)) return { ok: false, err: "bad_ghostId" };

  const safe = /^[a-zA-Z0-9_\-]+$/;
  if (!safe.test(roomId) || !safe.test(ghostId)) return { ok: false, err: "bad_chars" };

  const name = isNonEmptyString(msg.name) ? safeStr(msg.name, LIMITS.roomNameMax) : "";
  const ttlMs = clampTtlMs(msg.ttlMs);
  const lang = isNonEmptyString(msg.lang) ? normLang(msg.lang) : "international";

  const nick = sanitizeNick(msg.nick);

  const isPrivate = !isPublicRoomId(roomId);
  let salt = null;
  let pwHash = null;

  if (isPrivate) {
    salt = isNonEmptyString(msg.salt) ? safeStr(msg.salt, LIMITS.saltMax) : null;
    pwHash = isNonEmptyString(msg.pwHash) ? safeStr(msg.pwHash, LIMITS.pwHashMax) : null;

    if (salt && !isSafeToken(salt)) return { ok: false, err: "bad_salt" };
    if (pwHash && !isHex64(String(pwHash).toLowerCase())) return { ok: false, err: "bad_pwHash" };
    if (pwHash) pwHash = String(pwHash).toLowerCase();
  }

  return { ok: true, roomId, ghostId, name, ttlMs, lang, nick, salt, pwHash };
}

function validateSay(msg) {
  if (!msg || msg.t !== "say") return { ok: false, err: "bad_type" };
  if (!isNonEmptyString(msg.text) || !capLen(msg.text, LIMITS.textMax)) return { ok: false, err: "bad_text" };
  return { ok: true, text: msg.text };
}

function validateWhisperKnock(msg) {
  if (!msg || msg.t !== "whisperKnock") return { ok: false, err: "bad_type" };
  if (!isNonEmptyString(msg.to) || !capLen(msg.to, LIMITS.ghostIdMax)) return { ok: false, err: "bad_to" };
  return { ok: true, to: msg.to };
}

function validateWhisperAccept(msg) {
  if (!msg || msg.t !== "whisperAccept") return { ok: false, err: "bad_type" };
  if (!isNonEmptyString(msg.from) || !capLen(msg.from, LIMITS.ghostIdMax)) return { ok: false, err: "bad_from" };
  return { ok: true, from: msg.from };
}

function validateWhisperSay(msg) {
  if (!msg || msg.t !== "whisperSay") return { ok: false, err: "bad_type" };
  if (!isNonEmptyString(msg.to) || !capLen(msg.to, LIMITS.ghostIdMax)) return { ok: false, err: "bad_to" };
  if (!isNonEmptyString(msg.text) || !capLen(msg.text, LIMITS.textMax)) return { ok: false, err: "bad_text" };
  return { ok: true, to: msg.to, text: msg.text };
}

function validateWhisperEnd(msg) {
  if (!msg || msg.t !== "whisperEnd") return { ok: false, err: "bad_type" };
  if (!isNonEmptyString(msg.with) || !capLen(msg.with, LIMITS.ghostIdMax)) return { ok: false, err: "bad_with" };
  return { ok: true, with: msg.with };
}

function ensureInRoom(ws) {
  const st = ws._gm;
  if (!st?.roomId || !st?.ghostId) return { ok: false, err: "not_joined" };
  const room = rooms.get(st.roomId);
  if (!room) return { ok: false, err: "room_missing" };
  return { ok: true, room, roomId: st.roomId, ghostId: st.ghostId };
}

function sendThrottle(ws, what) {
  metrics.throttled++;
  wsSend(ws, { t: "throttle", what });
}

function strike(ws, reason, closeCode = 1008) {
  ws._gm.strikes = (ws._gm.strikes || 0) + 1;
  if (ws._gm.strikes >= MAX_STRIKES) {
    try { ws.close(closeCode, reason); } catch {}
  }
}

wss.on("connection", (ws) => {
  ws._gm = {
    roomId: null,
    ghostId: null,
    strikes: 0,

    rlChat: makeLimiter({ capacity: 12, refillPerSec: 6 }),
    rlWhisper: makeLimiter({ capacity: 8, refillPerSec: 3 }),
    rlHeavy: makeLimiter({ capacity: 6, refillPerSec: 2 })
  };

  ws.isAlive = true;
  ws.on("pong", () => (ws.isAlive = true));

  ws.on("message", (data, isBinary) => {
    try {
      const bytes =
        typeof data === "string"
          ? Buffer.byteLength(data, "utf8")
          : (data?.length ?? Buffer.byteLength(String(data)));

      if (bytes > LIMITS.jsonMaxBytes) {
        metrics.tooLarge++;
        wsSend(ws, { t: "error", code: "payload_too_large" });
        return closeWS(ws, 1009, "payload_too_large");
      }

      if (isBinary) {
        metrics.binaryNotAllowed++;
        wsSend(ws, { t: "error", code: "binary_not_allowed" });
        strike(ws, "binary_not_allowed", 1003);
        return;
      }
    } catch {
      wsSend(ws, { t: "error", code: "bad_payload" });
      strike(ws, "bad_payload", 1008);
      return;
    }

    const raw = typeof data === "string" ? data : data.toString("utf8");
    const parsed = safeJsonParse(raw);

    if (!parsed.ok) {
      if (parsed.err === "invalid_json") metrics.badJson++;
      if (parsed.err === "payload_too_large") metrics.tooLarge++;

      wsSend(ws, { t: "error", code: parsed.err });
      strike(ws, parsed.err, parsed.err === "invalid_json" ? 1003 : 1009);
      try { ws.close(1008, "bad payload"); } catch {}
      return;
    }

    const msg = parsed.value;

    if (!isObj(msg) || !isNonEmptyString(msg.t)) {
      metrics.invalidShape++;
      wsSend(ws, { t: "error", code: "bad_message" });
      strike(ws, "bad_message", 1008);
      try { ws.close(1008, "bad message"); } catch {}
      return;
    }

    // ROOM DIRECTORY: allow even if not joined
    if (msg.t === "roomsGet") {
      if (!ws._gm.rlHeavy.consume(1)) {
        sendThrottle(ws, "roomsGet");
        return;
      }
      const list = [];
      for (const [rid, room] of rooms) {
        if (!isPublicRoomId(rid)) continue;
        const snap = publicRoomSnapshot(rid, room);
        if (snap.hereNow > 0) list.push(snap);
      }
      list.sort((a, b) => (b.hereNow - a.hereNow) || (b.expiresAt - a.expiresAt));
      wsSend(ws, { t: "rooms", rooms: list });
      return;
    }

    // JOIN
    if (msg.t === "join") {
      if (!ws._gm.rlHeavy.consume(1)) {
        wsSend(ws, { t: "error", code: "rate_limited" });
        sendThrottle(ws, "join");
        return;
      }

      const v = validateJoin(msg);
      if (!v.ok) {
        metrics.invalidShape++;
        wsSend(ws, { t: "error", code: v.err });
        strike(ws, `invalid:${v.err}`, 1008);
        return;
      }

      if (!rooms.has(v.roomId) && rooms.size >= MAX_ROOMS) {
        wsSend(ws, { t: "error", code: "server_busy" });
        return closeWS(ws, 1013, "server_busy");
      }

      // leave old room first
      leaveCurrentRoom(ws);

      // Enforce private room lock (p_* rooms)
      const isPrivate = !isPublicRoomId(v.roomId);
      let room = rooms.get(v.roomId);

      if (isPrivate) {
        if (!v.salt || !v.pwHash) {
          wsSend(ws, { t: "error", code: "private_requires_lock" });
          return;
        }

        if (!room) {
          room = getOrCreateRoom(v.roomId, v.name, v.ttlMs, null);
          if (!room) return closeWS(ws, 1013, "server_busy");
          room.lock = { salt: v.salt, pwHash: v.pwHash };
        } else {
          if (!room.lock?.salt || !room.lock?.pwHash) {
            wsSend(ws, { t: "error", code: "private_lock_missing" });
            return;
          }
          if (room.lock.salt !== v.salt || room.lock.pwHash !== v.pwHash) {
            wsSend(ws, { t: "error", code: "bad_password" });
            return;
          }
        }
      } else {
        room = getOrCreateRoom(v.roomId, v.name, v.ttlMs, v.lang);
        if (!room) return closeWS(ws, 1013, "server_busy");
      }

      if (room.clients.size >= MAX_CLIENTS_PER_ROOM) {
        wsSend(ws, { t: "error", code: "room_full" });
        return;
      }

      const assignedGhostId = makeUniqueGhostId(room, v.ghostId);

      room.clients.set(assignedGhostId, ws);
      room.sockets.add(ws);

      // keep room alive on join by chosen TTL
      room.expiresAt = Math.max(room.expiresAt, now() + v.ttlMs);

      if (isPublicRoomId(v.roomId)) {
        const cur = normLang(room.lang || "international");
        const incoming = normLang(v.lang || "international");
        if (cur === "international" && incoming !== "international") {
          room.lang = incoming;
        }
        if (!room.lang) room.lang = "international";
      }

      ws._gm.roomId = v.roomId;
      ws._gm.ghostId = assignedGhostId;
      ws._gm.nick = v.nick || ws._gm.nick || assignedGhostId;

      wsSend(ws, {
        t: "joined",
        roomId: v.roomId,
        ghostId: assignedGhostId,
        nick: ws._gm.nick || assignedGhostId,
        peers: Array.from(room.clients.keys()).filter((id) => id !== assignedGhostId)
      });

      broadcastRoom(room, { t: "presence", roomId: v.roomId, kind: "join", ghostId: assignedGhostId, nick: ws._gm.nick || assignedGhostId });

      if (isPublicRoomId(v.roomId)) {
        wsBroadcastAll(wss, { t: "roomUpsert", room: publicRoomSnapshot(v.roomId, room) });
        broadcastRoomDirectory(wss);
      }
      return;
    }

    // LEAVE
    if (msg.t === "leave") {
      if (!ws._gm.rlHeavy.consume(1)) {
        sendThrottle(ws, "leave");
        return;
      }
      leaveCurrentRoom(ws);
      wsSend(ws, { t: "left" });
      return;
    }

    // Everything else requires joined
    const inRoom = ensureInRoom(ws);
    if (!inRoom.ok) {
      wsSend(ws, { t: "error", code: inRoom.err });
      strike(ws, inRoom.err, 1008);
      return;
    }
    const { room, roomId, ghostId } = inRoom;

    // ✅ refresh TTL on activity by room's chosen TTL (not always 24h)
    room.expiresAt = Math.max(room.expiresAt, now() + (room.ttlMs || ROOM_TTL_MS));

    // SAY
    if (msg.t === "say") {
      if (!ws._gm.rlChat.consume(1)) {
        sendThrottle(ws, "say");
        return;
      }
      const v = validateSay(msg);
      if (!v.ok) {
        metrics.invalidShape++;
        wsSend(ws, { t: "error", code: v.err });
        strike(ws, `invalid:${v.err}`, 1008);
        return;
      }
      broadcastRoom(room, { t: "msg", roomId, from: ghostId, nick: ws._gm.nick || ghostId, text: v.text, ts: now() });
      return;
    }

    // WHISPER KNOCK
    if (msg.t === "whisperKnock") {
      if (!ws._gm.rlHeavy.consume(1)) {
        sendThrottle(ws, "whisperKnock");
        return;
      }
      const v = validateWhisperKnock(msg);
      if (!v.ok) {
        metrics.invalidShape++;
        wsSend(ws, { t: "error", code: v.err });
        strike(ws, `invalid:${v.err}`, 1008);
        return;
      }
      if (v.to === ghostId) {
        wsSend(ws, { t: "error", code: "cannot_whisper_self" });
        return;
      }

      const targetWs = room.clients.get(v.to);
      if (!targetWs) {
        wsWhisperFail(ws, { to: v.to, code: "offline" });
        return;
      }

      if (room.acceptedByGhost.has(ghostId) || room.acceptedByGhost.has(v.to)) {
        wsWhisperFail(ws, { to: v.to, code: "busy" });
        return;
      }

      const key = pendingKey(ghostId, v.to);
      if (room.pending.has(key)) {
        wsWhisperFail(ws, { to: v.to, code: "already_pending" });
        return;
      }

      const handle = setTimeout(() => {
        room.pending.delete(key);
        const requesterWs = room.clients.get(ghostId);
        if (requesterWs) wsWhisperFail(requesterWs, { to: v.to, code: "timeout" });
        const tWs = room.clients.get(v.to);
        if (tWs) wsSend(tWs, { t: "whisperCancel", roomId, from: ghostId, code: "timeout" });
      }, PENDING_TTL_MS);

      room.pending.set(key, handle);

      wsSend(targetWs, { t: "whisperIncoming", roomId, from: ghostId, nick: ws._gm.nick || ghostId });
      wsSend(ws, { t: "whisperPending", roomId, to: v.to, ttlMs: PENDING_TTL_MS });
      return;
    }

    // WHISPER ACCEPT
    if (msg.t === "whisperAccept") {
      if (!ws._gm.rlHeavy.consume(1)) {
        sendThrottle(ws, "whisperAccept");
        return;
      }
      const v = validateWhisperAccept(msg);
      if (!v.ok) {
        metrics.invalidShape++;
        wsSend(ws, { t: "error", code: v.err });
        strike(ws, `invalid:${v.err}`, 1008);
        return;
      }

      const from = v.from;
      if (from === ghostId) {
        wsSend(ws, { t: "error", code: "cannot_accept_self" });
        return;
      }

      const key = pendingKey(from, ghostId);
      const handle = room.pending.get(key);
      if (!handle) {
        wsWhisperFail(ws, { to: from, code: "no_pending" });
        return;
      }

      if (room.acceptedByGhost.has(ghostId) || room.acceptedByGhost.has(from)) {
        wsWhisperFail(ws, { to: from, code: "busy" });
        return;
      }

      clearTimeout(handle);
      room.pending.delete(key);

      const fromWs = room.clients.get(from);
      if (!fromWs) {
        wsWhisperFail(ws, { to: from, code: "offline" });
        return;
      }

      const sid = mkSessionId();

      room.acceptedByGhost.set(ghostId, { with: from, sid });
      room.acceptedByGhost.set(from, { with: ghostId, sid });

      wsSend(ws, { t: "whisperAccepted", roomId, with: from, sid });
      wsSend(fromWs, { t: "whisperAccepted", roomId, with: ghostId, sid });
      return;
    }

    // WHISPER SAY
    if (msg.t === "whisperSay") {
      if (!ws._gm.rlWhisper.consume(1)) {
        sendThrottle(ws, "whisperSay");
        return;
      }
      const v = validateWhisperSay(msg);
      if (!v.ok) {
        metrics.invalidShape++;
        wsSend(ws, { t: "error", code: v.err });
        strike(ws, `invalid:${v.err}`, 1008);
        return;
      }

      const to = v.to;
      const acc = room.acceptedByGhost.get(ghostId);
      if (!acc || acc.with !== to) {
        wsWhisperFail(ws, { to, code: "not_accepted" });
        return;
      }

      const targetWs = room.clients.get(to);
      if (!targetWs) {
        wsWhisperFail(ws, { to, code: "offline" });
        return;
      }

      wsSend(targetWs, { t: "whisperMsg", roomId, from: ghostId, nick: ws._gm.nick || ghostId, text: v.text, sid: acc.sid, ts: now() });
      wsSend(ws, { t: "whisperMsg", roomId, from: ghostId, nick: ws._gm.nick || ghostId, text: v.text, sid: acc.sid, ts: now(), echo: true });
      return;
    }

    // WHISPER END
    if (msg.t === "whisperEnd") {
      if (!ws._gm.rlHeavy.consume(1)) {
        sendThrottle(ws, "whisperEnd");
        return;
      }
      const v = validateWhisperEnd(msg);
      if (!v.ok) {
        metrics.invalidShape++;
        wsSend(ws, { t: "error", code: v.err });
        strike(ws, `invalid:${v.err}`, 1008);
        return;
      }

      const other = v.with;
      const acc = room.acceptedByGhost.get(ghostId);
      if (!acc || acc.with !== other) {
        wsWhisperFail(ws, { to: other, code: "not_accepted" });
        return;
      }

      room.acceptedByGhost.delete(ghostId);
      const otherAcc = room.acceptedByGhost.get(other);
      if (otherAcc?.with === ghostId) room.acceptedByGhost.delete(other);

      const otherWs = room.clients.get(other);
      if (otherWs) wsSend(otherWs, { t: "whisperEnd", roomId, with: ghostId, reason: "ended" });
      wsSend(ws, { t: "whisperEnd", roomId, with: other, reason: "ended" });
      return;
    }

    // Unknown type
    metrics.unknownType++;
    wsSend(ws, { t: "error", code: "unknown_type" });
    strike(ws, "unknown_type", 1008);
    try { ws.close(1008, "unknown type"); } catch {}
  });

  ws.on("close", () => {
    leaveCurrentRoom(ws);
  });

  ws.on("error", () => {});
});

// Heartbeat loop
const heartbeatInterval = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      try { ws.terminate(); } catch {}
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, HEARTBEAT_MS);

// Room cleanup loop
const cleanupInterval = setInterval(() => cleanupRoomsTick(wss), 10_000);

process.on("SIGINT", () => {
  clearInterval(heartbeatInterval);
  clearInterval(cleanupInterval);
  server.close(() => process.exit(0));
});

// =======================
// Start
// =======================
server.listen(PORT, () => {
  console.log(`[server] listening on http://localhost:${PORT} (${NODE_ENV})`);
  console.log(`[server] ws endpoint: ws://localhost:${PORT}/ws`);
});
