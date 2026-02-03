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
// Phase 4 — Hardening (Step 1 + 2 + 3)
//   Step 1: hard WS payload cap (maxPayload + bytes check)
//   Step 2: strike-based invalid JSON / bad shape
//   Step 3: strict message type allowlist + per-type validation
// =======================

// ---- Hardening constants ----
const MAX_JSON_BYTES = 8 * 1024;          // max WS message size
const MAX_TEXT_CHARS = 280;               // chat length cap
const MAX_ROOMID_CHARS = 48;
const MAX_GHOSTID_CHARS = 64;
const MAX_STRIKES = 3;                    // bad messages before close
const LOG_HEALTH_EVERY_MS = 30_000;

// Escalation: if a client keeps hitting rate limits, drop the socket.
// (Prevents busy-loop “spam send” clients from sticking around forever.)
const THROTTLE_WINDOW_MS = 10_000;
const MAX_THROTTLES_PER_WINDOW = 12;

// Optional: cap overall in-memory pressure
const MAX_ROOMS = 2_000;
const MAX_CLIENTS_PER_ROOM = 128;

// ---- tiny type helpers ----
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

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
  badPassword: 0,
  pwCooldown: 0,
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
      `invalid=${metrics.invalidShape} unknown=${metrics.unknownType} binary=${metrics.binaryNotAllowed} ` +
      `badPassword=${metrics.badPassword} pwCooldown=${metrics.pwCooldown}`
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

const LIMITS = {
  roomIdMax: MAX_ROOMID_CHARS,
  roomNameMax: 48,
  ghostIdMax: MAX_GHOSTID_CHARS,
  textMax: MAX_TEXT_CHARS,
  nickMax: 18,
  jsonMaxBytes: MAX_JSON_BYTES,

  // private room lock fields (in-memory only)
  saltMax: 80,
  pwHashMax: 80,
};

// Room TTL (ephemeral)
const ROOM_TTL_MS = 1000 * 60 * 60 * 24; // 24h (server max)
const ROOM_TTL_MIN_MS = 30_000;          // 30s (server min)
const HEARTBEAT_MS = 25_000;

// grace period so refresh/reconnect won't instantly kill a room
const EMPTY_GRACE_MS = 10_000;          // 10 seconds

// English-only (keep snapshot lang stable)
function normLang() {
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

// Simple token bucket per socket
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

function byteLen(data) {
  try {
    if (typeof data === "string") return Buffer.byteLength(data, "utf8");
    if (Buffer.isBuffer(data)) return data.length;
    if (data instanceof ArrayBuffer) return data.byteLength;
    if (ArrayBuffer.isView(data)) return data.byteLength;
    if (data && typeof data.byteLength === "number") return data.byteLength;
    return Buffer.byteLength(String(data), "utf8");
  } catch {
    return LIMITS.jsonMaxBytes + 1; // force failure
  }
}

function dataToUtf8String(data) {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer).toString("utf8");
  return String(data);
}

// =======================
// Rooms store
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
startHealthLogs(rooms);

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

// Production: trust the reverse proxy (e.g. Cloudflare) for secure redirects.
if (IS_PROD) app.set("trust proxy", 1);

// Production: if the request reached the origin over HTTP, redirect to HTTPS.
// (Cloudflare sets x-forwarded-proto.)
if (IS_PROD) {
  app.use((req, res, next) => {
    const proto = req.get("x-forwarded-proto");
    if (proto && proto !== "https") {
      return res.redirect(301, "https://" + req.headers.host + req.originalUrl);
    }
    next();
  });
}
app.use(
  helmet({
    crossOriginEmbedderPolicy: false,

    // Real CSP: no inline JS, only same-origin scripts.
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        "default-src": ["'self'"],
        "base-uri": ["'self'"],
        "frame-ancestors": ["'none'"],
        "form-action": ["'self'"],
        "img-src": ["'self'", "data:"],
        "script-src": ["'self'"],
        "style-src": ["'self'", "'unsafe-inline'"],
        "connect-src": ["'self'", "ws:", "wss:"],
        ...(IS_PROD ? { "upgrade-insecure-requests": [] } : {}),
      },
    },

    referrerPolicy: { policy: "no-referrer" },
    frameguard: { action: "deny" },

    // HSTS only makes sense once you're truly HTTPS-only (prod).
    hsts: IS_PROD
      ? {
          maxAge: 15552000, // 180 days
          includeSubDomains: true,
          preload: false,
        }
      : false,

    permissionsPolicy: {
      directives: {
        geolocation: [],
        microphone: [],
        camera: [],
        payment: [],
        usb: [],
      },
    },
  })
);


const publicDir = path.join(__dirname, "..", "public");
app.use(express.static(publicDir, { extensions: ["html"] }));
app.get("/health", (req, res) => res.json({ ok: true }));

const server = http.createServer(app);

// =======================
// WebSocket server
// =======================
// Step 1: maxPayload hard-cap at the ws layer
const wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.jsonMaxBytes });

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

function broadcastRoomExcept(room, exceptWs, obj) {
  const msg = JSON.stringify(obj);
  for (const ws of room.sockets) {
    if (ws === exceptWs) continue;
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(msg); } catch {}
    }
  }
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
      broadcastRoom(room, {
        t: "presence",
        roomId,
        kind: "leave",
        ghostId,
        nick: ws._gm.nick || ghostId,
      });
    } catch {}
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

// =======================
// Step 3 — strict validation (allowlist + per-type checks)
// =======================
const ALLOWED_TYPES = new Set([
  "roomsGet",
  "join",
  "leave",
  // Phase 5 — E2EE handshake + encrypted chat
  "cryptoHello",
  "cryptoHelloTo",
  "say_e2ee",
  // Phase 5.3 — sender-key scaling
  "e2eeBox",
  "say_sk",
]);

function validateJoin(msg) {
  if (!msg || msg.t !== "join") return { ok: false, err: "bad_type" };

  const { roomId, ghostId } = msg;

  if (!isNonEmptyString(roomId) || !capLen(roomId, LIMITS.roomIdMax)) return { ok: false, err: "bad_roomId" };
  if (!isNonEmptyString(ghostId) || !capLen(ghostId, LIMITS.ghostIdMax)) return { ok: false, err: "bad_ghostId" };

  const safe = /^[a-zA-Z0-9_\-]+$/;
  if (!safe.test(roomId) || !safe.test(ghostId)) return { ok: false, err: "bad_chars" };

  const name = isNonEmptyString(msg.name) ? safeStr(msg.name, LIMITS.roomNameMax) : "";
  const ttlMs = clampTtlMs(msg.ttlMs);
  const nick = sanitizeNick(msg.nick);

  const isPrivate = !isPublicRoomId(roomId);
  let salt = null;
  let pwHash = null;

  if (isPrivate) {
    salt = isNonEmptyString(msg.salt) ? safeStr(msg.salt, LIMITS.saltMax) : null;
    pwHash = isNonEmptyString(msg.pwHash) ? safeStr(msg.pwHash, LIMITS.pwHashMax) : null;

    if (!salt || !pwHash) return { ok: false, err: "private_requires_lock" };

    if (salt && !isSafeToken(salt)) return { ok: false, err: "bad_salt" };
    if (pwHash && !isHex64(String(pwHash).toLowerCase())) return { ok: false, err: "bad_pwHash" };
    pwHash = String(pwHash).toLowerCase();
  }

  return { ok: true, roomId, ghostId, name, ttlMs, nick, salt, pwHash };
}

function validateSay(msg, currentRoomId) {
  if (!msg || msg.t !== "say") return { ok: false, err: "bad_type" };

  // Optional semantic guard: if client includes roomId, it must match.
  if (msg.roomId != null && String(msg.roomId) !== String(currentRoomId)) {
    return { ok: false, err: "room_mismatch" };
  }

  if (!isNonEmptyString(msg.text) || !capLen(msg.text, LIMITS.textMax)) {
    return { ok: false, err: "bad_text" };
  }

  return { ok: true, text: msg.text };
}

// =======================
// Phase 5 — E2EE messages
// =======================

function isPlainObject(o) {
  return !!o && typeof o === "object" && !Array.isArray(o);
}

function isB64ish(s, max) {
  return typeof s === "string" && s.length > 0 && s.length <= max;
}

function isEcdhP256Jwk(pub) {
  if (!isPlainObject(pub)) return false;
  if (pub.kty !== "EC") return false;
  if (pub.crv !== "P-256") return false;
  if (!capLen(String(pub.x || ""), 128) || !capLen(String(pub.y || ""), 128)) return false;
  return isNonEmptyString(pub.x) && isNonEmptyString(pub.y);
}

function isX25519Jwk(pub) {
  if (!isPlainObject(pub)) return false;
  if (pub.kty !== "OKP") return false;
  if (pub.crv !== "X25519") return false;
  if (!capLen(String(pub.x || ""), 128)) return false;
  return isNonEmptyString(pub.x);
}

function validateHelloKeys(keys) {
  if (!Array.isArray(keys)) return null;
  if (keys.length < 1 || keys.length > 2) return null; // keep it tight
  const out = [];
  const seen = new Set();
  for (const k of keys) {
    if (!isPlainObject(k)) return null;
    const alg = String(k.alg || "");
    if (alg !== "P-256" && alg !== "X25519") return null;
    if (seen.has(alg)) return null;
    const keyId = String(k.keyId || "");
    if (!isSafeToken(keyId) || !capLen(keyId, 64)) return null;

    const pub = k.pub;
    if (alg === "P-256") {
      if (!isEcdhP256Jwk(pub)) return null;
    } else {
      if (!isX25519Jwk(pub)) return null;
    }

    seen.add(alg);
    out.push({ alg, keyId, pub });
  }
  return out;
}


function validateCryptoHello(msg) {
  if (!msg || msg.t !== "cryptoHello") return { ok: false, err: "bad_type" };
  if (Number(msg.v) !== 1) return { ok: false, err: "bad_version" };

  const keys = validateHelloKeys(msg.keys);

  // Legacy fields (P-256) kept for compatibility
  const hasLegacy = isSafeToken(msg.keyId) && capLen(msg.keyId, 64) && isEcdhP256Jwk(msg.pub);

  if (!keys && !hasLegacy) return { ok: false, err: "bad_pub" };

  // Prefer P-256 legacy fields for top-level (so old clients can read),
  // otherwise fall back to the first validated key entry.
  let keyId = null;
  let pub = null;

  if (hasLegacy) {
    keyId = String(msg.keyId);
    pub = msg.pub;
  } else if (keys && keys.length) {
    // If peer didn't send legacy, choose P-256 if present, else first.
    const p256 = keys.find(k => k.alg === "P-256");
    keyId = String((p256 || keys[0]).keyId);
    pub = (p256 || keys[0]).pub;
  }

  return { ok: true, v: 1, keyId, pub, keys: keys || null };
}


function validateCryptoHelloTo(msg) {
  if (!msg || msg.t !== "cryptoHelloTo") return { ok: false, err: "bad_type" };
  if (Number(msg.v) !== 1) return { ok: false, err: "bad_version" };
  if (!isNonEmptyString(msg.to) || !capLen(msg.to, LIMITS.ghostIdMax)) return { ok: false, err: "bad_to" };

  const keys = validateHelloKeys(msg.keys);

  // Legacy fields (P-256) kept for compatibility
  const hasLegacy = isSafeToken(msg.keyId) && capLen(msg.keyId, 64) && isEcdhP256Jwk(msg.pub);

  if (!keys && !hasLegacy) return { ok: false, err: "bad_pub" };

  let keyId = null;
  let pub = null;

  if (hasLegacy) {
    keyId = String(msg.keyId);
    pub = msg.pub;
  } else if (keys && keys.length) {
    const p256 = keys.find(k => k.alg === "P-256");
    keyId = String((p256 || keys[0]).keyId);
    pub = (p256 || keys[0]).pub;
  }

  return { ok: true, v: 1, to: String(msg.to), keyId, pub, keys: keys || null };
}


function validateSayE2EE(msg, room) {
  if (!msg || msg.t !== "say_e2ee") return { ok: false, err: "bad_type" };
  if (Number(msg.v) !== 1) return { ok: false, err: "bad_version" };
  if (!isPlainObject(msg.boxes)) return { ok: false, err: "bad_boxes" };

  const keys = Object.keys(msg.boxes);
  if (keys.length === 0) return { ok: false, err: "empty" };
  if (keys.length > Math.max(1, room.clients.size)) return { ok: false, err: "too_many" };

  const out = {};
  for (const k of keys) {
    // only allow boxes for ghosts currently in the room
    if (!room.clients.has(k)) continue;
    const box = msg.boxes[k];
    if (!isPlainObject(box)) continue;
    if (!isB64ish(box.n, 128) || !isB64ish(box.c, 4096)) continue;
    out[k] = { n: String(box.n), c: String(box.c) };
  }

  if (Object.keys(out).length === 0) return { ok: false, err: "no_valid_targets" };
  return { ok: true, v: 1, boxes: out };
}

// Phase 5.3 — generic E2EE small box relay (used for sender-key exchange)
function validateE2EEBox(msg, room) {
  if (!msg || msg.t !== "e2eeBox") return { ok: false, err: "bad_type" };
  if (Number(msg.v) !== 1) return { ok: false, err: "bad_version" };
  if (!isNonEmptyString(msg.to) || !capLen(msg.to, LIMITS.ghostIdMax)) return { ok: false, err: "bad_to" };
  if (!room.clients.has(String(msg.to))) return { ok: false, err: "bad_to" };
  if (!isB64ish(msg.n, 128) || !isB64ish(msg.c, 4096)) return { ok: false, err: "bad_box" };
  return { ok: true, v: 1, to: String(msg.to), n: String(msg.n), c: String(msg.c) };
}

// Phase 5.3 — sender-key encrypted room message (single ciphertext per message)
function validateSaySK(msg) {
  if (!msg || msg.t !== "say_sk") return { ok: false, err: "bad_type" };
  if (Number(msg.v) !== 1) return { ok: false, err: "bad_version" };
  if (!isSafeToken(msg.skId) || !capLen(msg.skId, 64)) return { ok: false, err: "bad_skId" };
  if (!isB64ish(msg.n, 128) || !isB64ish(msg.c, 4096)) return { ok: false, err: "bad_box" };
  return { ok: true, v: 1, skId: String(msg.skId), n: String(msg.n), c: String(msg.c) };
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

  // Track how often this socket hits rate limits.
  // If it happens repeatedly in a short window, close the socket.
  const st = ws._gm || (ws._gm = {});
  const t = now();
  const start = Number(st.throttleWindowStart || 0);
  if (!start || (t - start) > THROTTLE_WINDOW_MS) {
    st.throttleWindowStart = t;
    st.throttleCount = 0;
  }
  st.throttleCount = (st.throttleCount || 0) + 1;

  wsSend(ws, { t: "throttle", what, retryInMs: 0, count: st.throttleCount });

  if (st.throttleCount >= MAX_THROTTLES_PER_WINDOW) {
    // One clear error code so the client can surface a friendly message.
    wsSend(ws, { t: "error", code: "throttle_abuse", retryInMs: THROTTLE_WINDOW_MS });
    closeWS(ws, 1008, "throttle_abuse");
  }
}

function pwCooldownRemainingMs(ws) {
  const until = Number(ws?._gm?.badPwUntil || 0);
  const rem = until - now();
  return rem > 0 ? rem : 0;
}

// Track failed private-room password attempts per socket.
// - wrong password increases badPwCount and applies exponential cooldown
// - cooldown is stored in ws._gm.badPwUntil
// NOTE: this is per-connection. If you reconnect, counters reset.

function noteBadPassword(ws) {
  metrics.badPassword++;
  ws._gm.badPwCount = (ws._gm.badPwCount || 0) + 1;

  // exponential backoff: 1s, 2s, 4s, 8s (cap 15s)
  const exp = Math.min(ws._gm.badPwCount - 1, 4);
  const delayMs = Math.min(15_000, 1000 * (2 ** exp));

  // Extend cooldown (never shorten an existing one)
  const prevUntil = Number(ws._gm.badPwUntil || 0);
  ws._gm.badPwUntil = Math.max(prevUntil, now() + delayMs);

  return { delayMs, count: ws._gm.badPwCount, until: ws._gm.badPwUntil };
}

function notePwCooldownHit(ws) {
  // User is retrying during cooldown. Treat as an attempt and extend backoff.
  // This makes “spam click join” actually lock out after a few tries.
  metrics.pwCooldown++;
  ws._gm.badPwCount = (ws._gm.badPwCount || 0) + 1;

  const exp = Math.min(ws._gm.badPwCount - 1, 4);
  const delayMs = Math.min(15_000, 1000 * (2 ** exp));

  const prevUntil = Number(ws._gm.badPwUntil || 0);
  ws._gm.badPwUntil = Math.max(prevUntil, now() + delayMs);

  const retryInMs = pwCooldownRemainingMs(ws);
  return { retryInMs, delayMs, count: ws._gm.badPwCount, until: ws._gm.badPwUntil };
}

function resetBadPassword(ws) {
  ws._gm.badPwCount = 0;
  ws._gm.badPwUntil = 0;
}

function strike(ws, reason, closeCode = 1008) {
  ws._gm.strikes = (ws._gm.strikes || 0) + 1;
  if (ws._gm.strikes >= MAX_STRIKES) {
    closeWS(ws, closeCode, reason);
  }
}

wss.on("connection", (ws) => {
  ws._gm = {
    roomId: null,
    ghostId: null,
    nick: "",
    strikes: 0,

    // Throttle escalation (rate-limit abuse)
    throttleWindowStart: now(),
    throttleCount: 0,

    rlChat: makeLimiter({ capacity: 12, refillPerSec: 6 }),
    rlHeavy: makeLimiter({ capacity: 6, refillPerSec: 2 }),
  };

  ws.isAlive = true;
  ws.on("pong", () => (ws.isAlive = true));

  ws.on("message", (data, isBinary) => {
    // Step 1: size cap (bytes)
    const bytes = byteLen(data);
    if (bytes > LIMITS.jsonMaxBytes) {
      metrics.tooLarge++;
      wsSend(ws, { t: "error", code: "payload_too_large" });
      return closeWS(ws, 1009, "payload_too_large");
    }

    // Binary messages are not allowed
    if (isBinary) {
      metrics.binaryNotAllowed++;
      wsSend(ws, { t: "error", code: "binary_not_allowed" });
      strike(ws, "binary_not_allowed", 1003);
      return;
    }

    // Step 2: safe JSON parse
    const raw = dataToUtf8String(data);
    const parsed = safeJsonParse(raw);

    if (!parsed.ok) {
      if (parsed.err === "invalid_json") metrics.badJson++;
      if (parsed.err === "payload_too_large") metrics.tooLarge++;

      wsSend(ws, { t: "error", code: parsed.err });

      // invalid_json => close code 1003 when strikes exhausted
      const code = (parsed.err === "invalid_json") ? 1003 : 1008;
      strike(ws, parsed.err, code);
      return;
    }

    const msg = parsed.value;

    if (!isObj(msg) || !isNonEmptyString(msg.t)) {
      metrics.invalidShape++;
      wsSend(ws, { t: "error", code: "bad_message" });
      strike(ws, "bad_message", 1008);
      return;
    }

    // Step 3: strict allowlist
    // Phase 5.1 — strict E2EE-only: reject plaintext chat
    if (msg.t === "say") {
      wsSend(ws, { t: "error", code: "e2ee_required" });
      strike(ws, "e2ee_required", 1008);
      return;
    }

    if (!ALLOWED_TYPES.has(msg.t)) {
      metrics.unknownType++;
      wsSend(ws, { t: "error", code: "unknown_type" });
      strike(ws, "unknown_type", 1008);
      return;
    }

    // roomsGet (allowed even if not joined)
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

    // join (allowed even if not joined)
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

      const isPrivate = !isPublicRoomId(v.roomId);
      let room = rooms.get(v.roomId);

      // If we're in a password cooldown, normally block.
      // UX exception: if the provided lock matches the existing room lock, allow immediate join
      // (so users can correct a typo without waiting).
      const rem = pwCooldownRemainingMs(ws);
      if (rem > 0) {
        const lockMatches = !!(
          isPrivate &&
          room &&
          room.lock?.salt &&
          room.lock?.pwHash &&
          room.lock.salt === v.salt &&
          room.lock.pwHash === v.pwHash
        );

        if (!lockMatches) {
          const hit = notePwCooldownHit(ws);
          wsSend(ws, { t: "error", code: "bad_password_cooldown", retryInMs: hit.retryInMs });
          if (hit.count >= 3) closeWS(ws, 1008, "bad_password");
          return;
        }
      }

      if (!rooms.has(v.roomId) && rooms.size >= MAX_ROOMS) {
        wsSend(ws, { t: "error", code: "server_busy" });
        return closeWS(ws, 1013, "server_busy");
      }

      if (isPrivate) {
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
            const info = noteBadPassword(ws);
            const retryInMs = pwCooldownRemainingMs(ws);
            wsSend(ws, { t: "error", code: "bad_password", retryInMs });
            if (info.count >= 3) closeWS(ws, 1008, "bad_password");
            return;
          }
        }
      } else {
        room = getOrCreateRoom(v.roomId, v.name, v.ttlMs, "international");
        if (!room) return closeWS(ws, 1013, "server_busy");
      }

      // Only leave the current room once we know this join will succeed.
      leaveCurrentRoom(ws);

      if (room.clients.size >= MAX_CLIENTS_PER_ROOM) {
        wsSend(ws, { t: "error", code: "room_full" });
        return;
      }

      const assignedGhostId = makeUniqueGhostId(room, v.ghostId);

      room.clients.set(assignedGhostId, ws);
      room.sockets.add(ws);

      // keep room alive on join by chosen TTL
      room.expiresAt = Math.max(room.expiresAt, now() + v.ttlMs);

      ws._gm.roomId = v.roomId;
      ws._gm.ghostId = assignedGhostId;
      ws._gm.nick = v.nick || assignedGhostId;
      resetBadPassword(ws);

      const peerIds = Array.from(room.clients.keys()).filter((id) => id !== assignedGhostId);
      const peersInfo = peerIds.map((id) => {
        const pws = room.clients.get(id);
        const pn = pws?._gm?.nick || id;
        return { ghostId: id, nick: pn };
      });

      wsSend(ws, {
        t: "joined",
        roomId: v.roomId,
        ghostId: assignedGhostId,
        nick: ws._gm.nick,
        peers: peerIds,
        peersInfo,
      });

      broadcastRoom(room, {
        t: "presence",
        roomId: v.roomId,
        kind: "join",
        ghostId: assignedGhostId,
        nick: ws._gm.nick,
      });

      if (isPublicRoomId(v.roomId)) {
        wsBroadcastAll(wss, { t: "roomUpsert", room: publicRoomSnapshot(v.roomId, room) });
        broadcastRoomDirectory(wss);
      }
      return;
    }

    // leave
    if (msg.t === "leave") {
      if (!ws._gm.rlHeavy.consume(1)) {
        sendThrottle(ws, "leave");
        return;
      }

      // Optional semantic guard: if client includes roomId, it must match.
      if (msg.roomId != null && ws._gm.roomId && String(msg.roomId) !== String(ws._gm.roomId)) {
        wsSend(ws, { t: "error", code: "room_mismatch" });
        strike(ws, "room_mismatch", 1008);
        return;
      }

      leaveCurrentRoom(ws);
      wsSend(ws, { t: "left" });
      return;
    }

    // everything else requires joined
    const inRoom = ensureInRoom(ws);
    if (!inRoom.ok) {
      wsSend(ws, { t: "error", code: inRoom.err });
      strike(ws, inRoom.err, 1008);
      return;
    }

    const { room, roomId, ghostId } = inRoom;

    // refresh TTL on activity by room's chosen TTL
    room.expiresAt = Math.max(room.expiresAt, now() + (room.ttlMs || ROOM_TTL_MS));

    // Phase 5 — E2EE handshake broadcast
    if (msg.t === "cryptoHello") {
      if (!ws._gm.rlHeavy.consume(1)) {
        sendThrottle(ws, "cryptoHello");
        return;
      }

      const v = validateCryptoHello(msg);
      if (!v.ok) {
        metrics.invalidShape++;
        wsSend(ws, { t: "error", code: v.err });
        strike(ws, `invalid:${v.err}`, 1008);
        return;
      }

      broadcastRoomExcept(room, ws, {
        t: "cryptoHello",
        roomId,
        from: ghostId,
        nick: ws._gm.nick || ghostId,
        v: v.v,
        keyId: v.keyId,
        pub: v.pub,
        keys: v.keys || undefined,
        ts: now(),
      });
      return;
    }

    // Phase 5 — E2EE handshake targeted
    if (msg.t === "cryptoHelloTo") {
      if (!ws._gm.rlHeavy.consume(1)) {
        sendThrottle(ws, "cryptoHelloTo");
        return;
      }

      const v = validateCryptoHelloTo(msg);
      if (!v.ok) {
        metrics.invalidShape++;
        wsSend(ws, { t: "error", code: v.err });
        strike(ws, `invalid:${v.err}`, 1008);
        return;
      }

      const targetWs = room.clients.get(v.to);
      if (targetWs && targetWs.readyState === WebSocket.OPEN) {
        wsSend(targetWs, {
          t: "cryptoHelloTo",
          roomId,
          from: ghostId,
          nick: ws._gm.nick || ghostId,
          v: v.v,
          keyId: v.keyId,
          pub: v.pub,
          keys: v.keys || undefined,
          ts: now(),
        });
      }
      return;
    }

    // Phase 5.3 — encrypted small box relay (used for sender-key exchange)
    if (msg.t === "e2eeBox") {
      if (!ws._gm.rlChat.consume(1)) {
        sendThrottle(ws, "e2eeBox");
        return;
      }

      const v = validateE2EEBox(msg, room);
      if (!v.ok) {
        metrics.invalidShape++;
        wsSend(ws, { t: "error", code: v.err });
        strike(ws, `invalid:${v.err}`, 1008);
        return;
      }

      const targetWs = room.clients.get(v.to);
      if (targetWs && targetWs.readyState === WebSocket.OPEN) {
        wsSend(targetWs, {
          t: "e2eeBox",
          roomId,
          from: ghostId,
          nick: ws._gm.nick || ghostId,
          v: v.v,
          n: v.n,
          c: v.c,
          ts: now(),
        });
      }
      return;
    }

    // Phase 5.3 — encrypted room message (sender-key, one ciphertext)
    if (msg.t === "say_sk") {
      if (!ws._gm.rlChat.consume(1)) {
        sendThrottle(ws, "say_sk");
        return;
      }

      const v = validateSaySK(msg);
      if (!v.ok) {
        metrics.invalidShape++;
        wsSend(ws, { t: "error", code: v.err });
        strike(ws, `invalid:${v.err}`, 1008);
        return;
      }

      broadcastRoomExcept(room, ws, {
        t: "msg_sk",
        roomId,
        from: ghostId,
        nick: ws._gm.nick || ghostId,
        v: v.v,
        skId: v.skId,
        n: v.n,
        c: v.c,
        ts: now(),
      });
      return;
    }

    // Phase 5 — encrypted room message
    if (msg.t === "say_e2ee") {
      if (!ws._gm.rlChat.consume(1)) {
        sendThrottle(ws, "say_e2ee");
        return;
      }

      const v = validateSayE2EE(msg, room);
      if (!v.ok) {
        metrics.invalidShape++;
        wsSend(ws, { t: "error", code: v.err });
        strike(ws, `invalid:${v.err}`, 1008);
        return;
      }

      // Route to everyone except sender. Each recipient picks its own box.
      broadcastRoomExcept(room, ws, {
        t: "msg_e2ee",
        roomId,
        from: ghostId,
        nick: ws._gm.nick || ghostId,
        v: v.v,
        boxes: v.boxes,
        ts: now(),
      });
      return;
    }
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
