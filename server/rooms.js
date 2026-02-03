// server/rooms.js
// Rooms store + lifecycle helpers (in-memory only, no DB, no disk)

export function createRoomsStore({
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
}) {
  const rooms = new Map();

  function isPublicRoomId(roomId) {
    // Treat p_* as private, never listed
    return !(String(roomId || "").startsWith("p_"));
  }

  function publicRoomSnapshot(roomId, room) {
    return {
      id: roomId,
      name: room.name || roomId,
      hereNow: room.clients.size,
      expiresAt: room.expiresAt,
      lang: normLang(room.lang || "international"),
    };
  }

  function broadcastRoomDirectory(wss) {
    const list = [];
    for (const [rid, room] of rooms) {
      if (!isPublicRoomId(rid)) continue;
      const snap = publicRoomSnapshot(rid, room);
      if (snap.hereNow > 0) list.push(snap);
    }
    list.sort((a, b) => (b.hereNow - a.hereNow) || (b.expiresAt - a.expiresAt));
    wsBroadcastAll(wss, { t: "rooms", rooms: list });
  }

  function getOrCreateRoom(roomId, roomNameHint = "", ttlMsHint = null, langHint = null) {
    let room = rooms.get(roomId);
    const ttlMs = clampTtlMs(ttlMsHint);

    // store language only for public rooms
    const publicLang = isPublicRoomId(roomId) ? normLang(langHint) : undefined;

    if (!room) {
      // Global cap
      if (rooms.size >= MAX_ROOMS) return null;

      room = {
        id: roomId,
        name: safeStr(roomNameHint || roomId, LIMITS.roomNameMax),
        lang: publicLang || "international",
        ttlMs,                          // store chosen room TTL
        createdAt: now(),
        expiresAt: now() + ttlMs,
        clients: new Map(),             // ghostId -> ws
        sockets: new Set(),             // all ws currently in this room
        pending: new Map(),             // "from->to" -> timeout handle
        acceptedByGhost: new Map(),     // ghostId -> {with,sid}
        emptyTimer: null,               // grace timer for empty rooms
        lock: null,                     // private lock {salt,pwHash}
      };

      rooms.set(roomId, room);
      return room;
    }

    // Existing room: cancel empty grace timer
    if (room.emptyTimer) {
      clearTimeout(room.emptyTimer);
      room.emptyTimer = null;
    }

    // Keep chosen TTL stable; only set if missing
    if (!room.ttlMs) room.ttlMs = ttlMs;

    // Extend TTL on activity
    room.expiresAt = Math.max(room.expiresAt, now() + ttlMs);

    // Apply name hint only if room name is empty or equals roomId
    const hint = safeStr(roomNameHint || "", LIMITS.roomNameMax).trim();
    if (hint && (!room.name || room.name === roomId)) {
      room.name = hint;
    }

    // Language: only public rooms
    if (isPublicRoomId(roomId)) {
      const incoming = normLang(langHint);
      const cur = normLang(room.lang || "international");
      if (incoming && incoming !== "international" && cur === "international") {
        room.lang = incoming;
      }
      if (!room.lang) room.lang = "international";
    }

    return room;
  }

  function expireRoom(roomId, wss, reason = "ttl") {
    const room = rooms.get(roomId);
    if (!room) return;

    if (room.emptyTimer) {
      try { clearTimeout(room.emptyTimer); } catch {}
      room.emptyTimer = null;
    }

    for (const ws of room.sockets) {
      wsSend(ws, { t: "roomExpired", roomId, reason });
      try { ws.close(1000, "room expired"); } catch {}
    }

    for (const [, handle] of room.pending) {
      try { clearTimeout(handle); } catch {}
    }

    rooms.delete(roomId);

    if (isPublicRoomId(roomId)) {
      wsBroadcastAll(wss, { t: "roomRemove", roomId });
      broadcastRoomDirectory(wss);
    }
  }

  function cleanupRoomsTick(wss) {
    const t = now();
    for (const [roomId, room] of rooms) {
      if (room.expiresAt <= t) expireRoom(roomId, wss, "ttl");
    }
  }

  function makeUniqueGhostId(room, desired) {
    const base = String(desired || "ghost").slice(0, LIMITS.ghostIdMax);
    if (!room.clients.has(base)) return base;

    for (let i = 0; i < 25; i++) {
      const gid = `${base}_${Math.floor(100 + Math.random() * 900)}`;
      if (!room.clients.has(gid)) return gid;
    }
    return `${base}_${Date.now().toString(36)}`.slice(0, LIMITS.ghostIdMax);
  }

  function roomIsFull(room) {
    return room.clients.size >= MAX_CLIENTS_PER_ROOM;
  }

  return {
    rooms,
    isPublicRoomId,
    publicRoomSnapshot,
    broadcastRoomDirectory,
    getOrCreateRoom,
    expireRoom,
    cleanupRoomsTick,
    makeUniqueGhostId,
    roomIsFull,
    EMPTY_GRACE_MS,
    ROOM_TTL_MS,
    ROOM_TTL_MIN_MS,
  };
}
