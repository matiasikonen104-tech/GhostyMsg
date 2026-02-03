// public/js/app.core.js
// GhostyMsg — Behavior phase (local/demo + real backend for room + whisper)
/*
  ============================================================
  FILE MAP (split into app.core.js / app.ui.js / app.ws.js)
  ------------------------------------------------------------
  [DOM REFS]
    - Sidebar tabs/views
    - Explore (search + language filter)
    - Create (visibility, expiry, tor, language)
    - Invite / Join UI
    - Sheet + Footer actions
    - Chat drawer template + PM UI
    - Toast

  [STATE]
    - rooms directory (server + local + demo)
    - active room
    - explore search + filter
    - invite + join flow
    - auto-rejoin (sessionStorage)
    - websocket connection state
    - whisper/PM state + timers + focus restore

  [FEATURES / "MODULES" INSIDE THIS FILE]
    - Language helpers
    - Explore filtering + rendering
    - Persist last public room (auto-rejoin)
    - WebSocket connect + messaging
    - Directory sync (roomsGet/rooms/roomUpsert/roomRemove)
    - UI helpers (mobile, toast, header)
    - Sheet (footer modal)
    - Tabs navigation
    - Demo rooms (offline fallback)
    - Chat drawer mount/unmount
    - Composer + drawer resize
    - Quick reactions (ephemeral DOM-only)
    - Whisper/PM flows (banner + sheet + overlay)
    - Invite links (private rooms) + navigation
    - Boot sequence + interval tick
  ============================================================
*/

// ============================================================================
// NOTE: When modularizing later, consider a single `state` object.

// ---------------- Room directory state ----------------
// rooms = server public rooms + local/private + demo
let rooms = [];
let activeRoomId = null;
// show "You entered the room." only once per room-enter
let enteredSystemShownForRoom = null;

// ---------------- Room peers state (active room only) ----------------
// FEATURE: show who is in the room right now (uses joined.peers + presence join/leave)
let roomPeerIds = new Set();

// ---------------- Peer nick cache (per room) ----------------
// FEATURE: show nicknames in People sheet and other UI when we know them.
// In-memory only (ephemeral) and scoped per room to avoid cross-room leaks.
const roomPeerNickMaps = new Map(); // Map<roomId, Map<ghostId, nick>>

function getRoomNickMap(roomId) {
  const rid = String(roomId || "");
  if (!rid) return new Map();
  let m = roomPeerNickMaps.get(rid);
  if (!m) {
    m = new Map();
    roomPeerNickMaps.set(rid, m);
  }
  return m;
}

function rememberPeerNick(ghostId, nick, roomId = activeRoomId) {
  const rid = String(roomId || "");
  const gid = String(ghostId || "");
  if (!rid || !gid || gid === "system") return;

  const n = String(nick || "").trim();
  if (!n) return;

  getRoomNickMap(rid).set(gid, n);
}

function displayNameForPeer(ghostId, roomId = activeRoomId) {
  const gid = String(ghostId || "");
  if (!gid) return "";
  if (!roomId) return gid;
  const n = getRoomNickMap(roomId).get(gid);
  return n ? String(n) : gid;
}

function resetRoomPeers() {
  roomPeerIds = new Set();
}

function applyJoinedPeers(peers) {
  const next = new Set();
  if (myGhostId) next.add(String(myGhostId));

  (Array.isArray(peers) ? peers : []).forEach(p => {
    const id = String(p || "");
    if (id && id !== "system") next.add(id);
  });

  roomPeerIds = next;
  renderPeopleCount();
  // Phase 5.1 — rekey on join/leave
  try { window.GM_E2EE?.updatePeers?.(); } catch {}
}

function applyPresenceToPeers(kind, ghostId) {
  const id = String(ghostId || "");
  if (!id || id === "system") return;

  if (kind === "join") roomPeerIds.add(id);
  if (kind === "leave") roomPeerIds.delete(id);

  // keep self included
  if (myGhostId) roomPeerIds.add(String(myGhostId));

  renderPeopleCount();
  // Phase 5.1 — rekey on join/leave
  try { window.GM_E2EE?.updatePeers?.(); } catch {}
}
// ============================================================================
// STATE
// ============================================================================
// EXPLORE: filtering helpers (public-only, standard network)
// ============================================================================
// FEATURE: Explore list should only show public + standard (no private, no tor)
function getPublicExploreRoomsAll() {
  return rooms.filter(r => r.visibility === "public" && r.network !== "tor");
}

// FEATURE: Explore language filter + search filter
function getExploreRoomsFiltered() {
  // base list (public + standard)
  const base = getPublicExploreRoomsAll();

  // search filter
  const q = norm(exploreQuery);
  if (!q) return { list: base, total: base.length, q: "" };

  const list = base.filter(r => {
    const hay = norm(`${r.name || ""} ${r.id || ""} ${r.hereNow || ""}`);
    return hay.includes(q);
  });

  return { list, total: base.length, q };
}

// FEATURE: Explore meta line (matches + total)
function updateSearchMetaUI(matchCount, totalCount, q) {
  if (!searchMeta) return;

  if (!q) { searchMeta.textContent = ""; return; }

  searchMeta.textContent = `${matchCount} match${matchCount === 1 ? "" : "es"} • ${totalCount} total`;
}

// FEATURE: show/hide the little "X" clear button
function syncSearchClearBtn() {
  if (!roomSearchClear) return;
  roomSearchClear.hidden = !String(exploreQuery || "").length;
}


// ============================================================================
// CREATE: visibility state + expiry state + invite payload state
// ============================================================================
// TIMERS + HISTORY GUARDS
// ============================================================================
let typingTimer = null;
let otherMsgTimer = null;
let fadeTimers = [];

// FEATURE: mobile back behavior
let isProgrammaticBack = false;


// ============================================================================
// IDENTITY (local-only ghost id; server may override on "joined")
// ============================================================================
// FEATURE: simple local identity used by WS + UI (no accounts)
let myGhostId = loadIdentity();

// Nickname (client-side only)
// - Stored in sessionStorage (tab memory) to reduce sticky identity.
// - Any old localStorage value is migrated once, then removed.
// - Sent to the server only as display metadata (not trusted)
const NICK_KEY = "ghosty_nick";

// One-time migration: move old nick from localStorage → sessionStorage
try {
  const oldNick = localStorage.getItem(NICK_KEY);
  if (oldNick && !sessionStorage.getItem(NICK_KEY)) {
    sessionStorage.setItem(NICK_KEY, oldNick);
  }
  if (oldNick) localStorage.removeItem(NICK_KEY);
} catch (_) {}

function loadNick() {
  try { return String(sessionStorage.getItem(NICK_KEY) || ""); }
  catch (_) { return ""; }
}

function sanitizeNick(raw) {
  const s = String(raw || "").trim();
  // Allow letters, numbers, space, _ and -
  const cleaned = s.replace(/[^a-zA-Z0-9 _-]/g, "");
  if (cleaned.length < 3) return "";
  return cleaned.slice(0, 18);
}

let myNick = sanitizeNick(loadNick());

function setNick(n) {
  const v = sanitizeNick(n);
  myNick = v;
  try {
    if (v) sessionStorage.setItem(NICK_KEY, v);
    else sessionStorage.removeItem(NICK_KEY);
  } catch (_) {}
}


const DEBUG = !!(location.hostname === "localhost" || location.hostname === "127.0.0.1");

// Client-side limits (mirror server caps)
const CLIENT_LIMITS = {
  maxWsJsonBytes: 8 * 1024,
  maxRoomText: 280,
  maxWhisperText: 280
};


if (DEBUG) window.myGhostId = myGhostId;


// ============================================================================
// BOOT HEALTH (visible banner if UI fails to bind or scripts crash)
// ============================================================================
function showBootBanner(title, detail) {
  if (document.getElementById("bootBanner")) return;

  const el = document.createElement("div");
  el.id = "bootBanner";
  el.className = "boot-banner";

  // Avoid innerHTML (treat error strings as untrusted).
  const strong = document.createElement("strong");
  strong.textContent = String(title || "GhostyMsg UI error");

  const small = document.createElement("small");
  small.textContent = String(detail || "");

  const btn = document.createElement("button");
  btn.id = "bootBannerReload";
  btn.type = "button";
  btn.textContent = "Reload";

  el.appendChild(strong);
  el.appendChild(small);
  el.appendChild(btn);

  const mount = () => {
    if (!document.body) return;
    document.body.appendChild(el);
  };

  if (document.readyState === "loading") {
    window.addEventListener("DOMContentLoaded", mount, { once: true });
  } else {
    mount();
  }

  el.addEventListener("click", (e) => {
    if (e.target && e.target.id === "bootBannerReload") location.reload();
  });
}

// Make runtime failures visible (no silent “nothing works”)
window.addEventListener("error", (e) => {
  const msg = (e && e.message) ? e.message : "Unknown error";
  showBootBanner("GhostyMsg UI error", msg);
});

window.addEventListener("unhandledrejection", (e) => {
  const reason = e && e.reason ? e.reason : null;
  const msg = reason ? (reason.message || String(reason)) : "Unhandled promise rejection";
  showBootBanner("GhostyMsg UI promise error", msg);
});



// ============================================================================
// PERSIST LAST PUBLIC ROOM (AUTO-REJOIN ON REFRESH)
// ============================================================================
// FEATURE: sessionStorage payload so refresh can rejoin even if directory is empty
function persistLastRoom(room) {
  try {
    if (!room || room.visibility !== "public") return; // only public auto-rejoin
    const payload = {
      id: String(room.id),
      exp: Number(room.expiresAt || 0),
      name: String(room.name || room.id),
    };
    sessionStorage.setItem(LAST_ROOM_KEY, JSON.stringify(payload));
  } catch (_) { }
}

function clearPersistedLastRoom() {
  try { sessionStorage.removeItem(LAST_ROOM_KEY); } catch (_) { }
}

// NEW FEATURE: read full payload (not only id) so we can rejoin even if directory is empty
function readPersistedLastRoom() {
  try {
    const raw = sessionStorage.getItem(LAST_ROOM_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || !obj.id) return null;

    const exp = Number(obj.exp || 0);
    if (exp && exp <= Date.now()) return null; // expired

    return {
      id: String(obj.id),
      exp: exp || 0,
      name: String(obj.name || obj.id),
    };
  } catch (_) {
    return null;
  }
}

// kept for compatibility with older code paths
function readPersistedLastRoomId() {
  const p = readPersistedLastRoom();
  return p ? p.id : null;
}

// NEW FEATURE: ensure the last-room exists locally so enterRoom() can work immediately
function ensureRoomForAutoRejoin(payload) {
  if (!payload || !payload.id) return null;

  const id = String(payload.id);
  const existing = rooms.find(r => r && r.id === id);

  // If we somehow already have it, just refresh fields
  if (existing) {
    if (existing.visibility !== "private") {
      existing.visibility = "public";
      existing.network = existing.network || "standard";
      existing.name = payload.name || existing.name || id;
      if (payload.exp) existing.expiresAt = payload.exp;
      if (existing._src !== "server") existing._src = existing._src || "rehydrate";
    }
    return existing;
  }

  // Create a lightweight local shell. Server will "roomUpsert" after join.
  const shell = {
    id,
    name: payload.name || id,
    hereNow: 1,
    expiresAt: payload.exp || (Date.now() + 30 * 60 * 1000),
    network: "standard",
    visibility: "public",
    _src: "rehydrate"
  };

  rooms.unshift(shell);
  return shell;
}

// NEW FEATURE: auto-rejoin immediately (don’t wait for directory)
function tryAutoRejoinImmediately() {
  if (activeRoomId) return false;
  if (!pendingAutoRejoinPayload || !pendingAutoRejoinPayload.id) return false;

  // Invite always wins
  if (readInviteFromUrl()) return false;

  const room = ensureRoomForAutoRejoin(pendingAutoRejoinPayload);
  if (!room) return false;

  // Clear pending so we don't re-trigger
  pendingAutoRejoinId = null;
  pendingAutoRejoinPayload = null;

  // Go (silent system message on refresh)
  setActiveTab("explore");
  enterRoom(room.id, { silentSystem: true, reason: "auto" });
  return true;
}

function tryAutoRejoinNow() {
  // kept as fallback: only works if directory contains room
  if (activeRoomId) return false;
  if (!pendingAutoRejoinId) return false;

  const room = rooms.find(r => r.id === pendingAutoRejoinId && r.visibility === "public");
  if (!room) return false;

  const id = pendingAutoRejoinId;
  pendingAutoRejoinId = null;
  pendingAutoRejoinPayload = null;

  // ensure UI is in a clean state (silent system message on refresh)
  setActiveTab("explore");
  enterRoom(id, { silentSystem: true, reason: "auto" });
  return true;
}


// ============================================================================
// ============================================================================
// DIRECTORY SYNC (roomsGet -> rooms, roomUpsert, roomRemove)
// ============================================================================
// NOTE: This chunk becomes "directory.js" later.

function mapServerRoomSnap(s) {
  return {
    id: String(s.id),
    name: String(s.name || s.id),
    hereNow: Math.max(0, Number(s.hereNow || 0)),
    expiresAt: Number(s.expiresAt || (Date.now() + 30 * 60 * 1000)),
    network: "standard",
    visibility: "public",
    _src: "server"
  };
}

function mergeRoomsPreferServer(serverList) {
  const serverMapped = serverList.map(mapServerRoomSnap);

  // Keep local rooms (private + any local-created rooms), drop demo rooms once server is alive
  const keep = rooms.filter(r =>
    r && r._src !== "demo" && (r.visibility === "private" || r._src === "local" || r._src === "rehydrate")
  );

  const map = new Map();

  // Server first (wins for public)
  for (const r of serverMapped) map.set(r.id, r);  // Keep private / local-only
  for (const r of keep) {
    if (r.visibility === "private") {
      map.set(r.id, r);                 // private always wins (never overwritten)
    } else {
      if (!map.has(r.id)) map.set(r.id, r);
    }
  }

  // Build final rooms array:

  // - public server rooms first (sorted)
  // - then local-only public
  // - then private
  const out = Array.from(map.values());
  out.sort((a, b) => {
    const aPub = a.visibility === "public";
    const bPub = b.visibility === "public";
    if (aPub !== bPub) return aPub ? -1 : 1;

    const aSrv = a._src === "server";
    const bSrv = b._src === "server";
    if (aSrv !== bSrv) return aSrv ? -1 : 1;

    // within server/public: hereNow desc, expiresAt desc
    if (aSrv && bSrv) return (b.hereNow - a.hereNow) || (b.expiresAt - a.expiresAt);

    // otherwise stable-ish
    return (b.expiresAt - a.expiresAt);
  });

  rooms = out;
}

function applyRoomsFromServer(list) {
  serverDirectoryReady = true;
  if (demoSeedTimer) { clearTimeout(demoSeedTimer); demoSeedTimer = null; }

  mergeRoomsPreferServer(list);
  renderExplore();

  // FEATURE: fallback auto-rejoin (if we didn't immediate-join for any reason)
  tryAutoRejoinNow();

  // Update header if currently inside one of these rooms
  if (activeRoomId) {
    const room = rooms.find(r => r.id === activeRoomId);
    if (room) setSidebarHeader(room.name, ["Ephemeral room", fmtEnding(room.expiresAt)]);
  }
}

function applyRoomUpsertFromServer(roomSnap) {
  serverDirectoryReady = true;
  if (demoSeedTimer) { clearTimeout(demoSeedTimer); demoSeedTimer = null; }

  const incoming = mapServerRoomSnap(roomSnap);

  // Merge single upsert (prefer server for public)
  const existing = rooms.find(r => r.id === incoming.id);
  if (!existing) {
    rooms.unshift(incoming);
  } else {
    if (existing.visibility === "private") {
      // ignore (private rooms never overwritten)
    } else {
      existing.name = incoming.name;
      existing.hereNow = incoming.hereNow;
      existing.expiresAt = incoming.expiresAt;
      existing.network = incoming.network;
      existing.visibility = incoming.visibility;
      existing._src = "server";
    }
  }

  renderExplore();

  // FEATURE: if this was the room we wanted to rejoin, do it now (fallback path)
  if (!activeRoomId && pendingAutoRejoinId && incoming.id === pendingAutoRejoinId) {
    tryAutoRejoinNow();
  }

  if (activeRoomId === incoming.id) {
    setSidebarHeader(incoming.name, ["Ephemeral room", fmtEnding(incoming.expiresAt)]);
    if (chatRoomNameEl) chatRoomNameEl.textContent = incoming.name;
  }
}

function applyRoomRemoveFromServer(roomId) {
  rooms = rooms.filter(r => r.id !== roomId);
  renderExplore();

  if (pendingAutoRejoinId === roomId) {
    pendingAutoRejoinId = null;
    pendingAutoRejoinPayload = null;
    clearPersistedLastRoom();
  }

  if (activeRoomId === roomId) {
    showToast("Room ended");
    exitRoomToBrand();
  }
}


// ============================================================================
// RANDOM HELPERS (for IDs, salts, short keys)
// ============================================================================
function secureRandomInt(maxExclusive) {
  const max = Math.max(1, Number(maxExclusive) || 1);
  const buf = new Uint32Array(1);
  (globalThis.crypto || window.crypto).getRandomValues(buf);
  return buf[0] % max;
}
function randomKey(len = 12) {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  let out = "";
  for (let i = 0; i < len; i++) out += alphabet[secureRandomInt(alphabet.length)];
  return out;
}


// ============================================================================
// IDENTITY (session storage)
// ============================================================================
function randomGhostDigits() {
  // 100..999 using crypto RNG
  try {
    const buf = new Uint32Array(1);
    (globalThis.crypto || window.crypto).getRandomValues(buf);
    return 100 + (buf[0] % 900);
  } catch (_) {
    // Fallback (should rarely happen in modern browsers)
    return 100 + Math.floor(Math.random() * 900);
  }
}

// One-time migration: move old id from localStorage → sessionStorage
try {
  const oldId = localStorage.getItem("ghosty_id");
  if (oldId && !sessionStorage.getItem("ghosty_id")) {
    sessionStorage.setItem("ghosty_id", oldId);
  }
  if (oldId) localStorage.removeItem("ghosty_id");
} catch (_) {}

function loadIdentity() {
  let id = null;
  try { id = sessionStorage.getItem("ghosty_id"); } catch (_) { }
  if (!id) {
    id = `ghost-${randomGhostDigits()}`;
    try { sessionStorage.setItem("ghosty_id", id); } catch (_) { }
  }
  return id;
}
function resetIdentity() {
  const id = `ghost-${randomGhostDigits()}`;
  try { sessionStorage.setItem("ghosty_id", id); } catch (_) { }
  return id;
}



// ============================================================================
// DEMO ROOMS (OFFLINE FALLBACK if server directory never arrives)
// ============================================================================
function minutesFromNow(min) { return Date.now() + min * 60 * 1000; }

function seedDemoRooms() {
  rooms = [
    { id: "r1", name: "Silent-124", hereNow: 4, expiresAt: minutesFromNow(18), network: "standard", visibility: "public", lang: "international", _src: "demo" },
    { id: "r2", name: "Ash-009", hereNow: 2, expiresAt: minutesFromNow(4), network: "standard", visibility: "public", lang: "international", _src: "demo" },
    { id: "r3", name: "Void-777", hereNow: 12, expiresAt: minutesFromNow(52), network: "standard", visibility: "public", lang: "international", _src: "demo" }
  ];
}

function scheduleDemoSeedIfNeeded() {
  if (demoSeedTimer) clearTimeout(demoSeedTimer);
  demoSeedTimer = setTimeout(() => {
    if (serverDirectoryReady) return;
    // Only seed if we still have no rooms at all
    if (!rooms.length) {
      seedDemoRooms();
      renderExplore();
    }
  }, 900);
}


// ============================================================================
// TIME FORMATTING (room expiry display)
// ============================================================================
function fmtEnding(expiresAt) {
  const ms = Math.max(0, expiresAt - Date.now());
  const totalMin = Math.floor(ms / 60000);

  if (totalMin <= 0) return "ending now";
  if (totalMin < 60) return `ending in ${totalMin}m`;

  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (m === 0) return `ending in ${h}h`;
  return `ending in ${h}h ${m}m`;
}

// JOIN INVITE: slightly more precise countdown so it visibly moves on short TTLs.
// Shows seconds for <10 minutes to avoid the "stuck at 4m" feeling.
function fmtInviteEnding(expiresAt) {
  const ms = Math.max(0, Number(expiresAt || 0) - Date.now());
  // Use ceil so "5m" doesn't instantly become "4m 59s" right after creation.
  const totalSec = Math.ceil(ms / 1000);
  if (totalSec <= 0) return "ending now";

  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;

  if (totalMin < 10) return `ending in ${totalMin}m ${sec}s`;
  if (totalMin < 60) return `ending in ${totalMin}m`;

  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (m === 0) return `ending in ${h}h`;
  return `ending in ${h}h ${m}m`;
}


// ============================================================================
// TICKS (offline demo tick vs online UI-only tick)
// ============================================================================
function tickRooms() {
  // OFFLINE-ONLY: random drift demo rooms + local expiry
  rooms.forEach(r => {
    if (r._src !== "demo") return;
    const drift = Math.random();
    if (drift < 0.25) r.hereNow = Math.max(1, r.hereNow - 1);
    else if (drift > 0.85) r.hereNow = Math.min(99, r.hereNow + 1);
  });

  const before = rooms.length;
  rooms = rooms.filter(r => r.expiresAt > Date.now());

  if (activeRoomId && !rooms.find(r => r.id === activeRoomId)) {
    exitRoomToBrand();
    return;
  }

  const exploreVisible = exploreView && !exploreView.hidden;
  if (before !== rooms.length || exploreVisible) renderExplore();

  if (activeRoomId) {
    const room = rooms.find(r => r.id === activeRoomId);
    if (room) setSidebarHeader(room.name, ["Ephemeral room", fmtEnding(room.expiresAt)]);
  }

}

// ONLINE-OR-OFFLINE: UI refresh tick (does NOT drift demo counts, does NOT fight server directory)
function tickUi() {
  // expire private/local/demo client-side if needed (server will remove server rooms)
  const now = Date.now();
  const before = rooms.length;

  rooms = rooms.filter(r => {
    const isServerPublic = r && r._src === "server" && r.visibility === "public";
    if (isServerPublic) return true; // server is source of truth
    return (r.expiresAt > now);      // local/private/demo can expire client-side
  });

  if (activeRoomId && !rooms.find(r => r.id === activeRoomId)) {
    showToast("Room ended");
    exitRoomToBrand();
    return;
  }

  // update countdown text
  const exploreVisible = exploreView && !exploreView.hidden;
  if (exploreVisible || before !== rooms.length) renderExplore();

  if (activeRoomId) {
    const room = rooms.find(r => r.id === activeRoomId);
    if (room) {
      setSidebarHeader(room.name, ["Ephemeral room", fmtEnding(room.expiresAt)]);
      // also update chat header meta (name & countdown)
      if (chatRoomNameEl) chatRoomNameEl.textContent = room.name;
      if (chatMetaEl) setChatHeader(room);
    }
  }

  // Keep invite countdown updating while user is on the Join screen.
  // (Must NOT depend on variables from app.ui.js, so we query DOM by id.)
  tickJoinInviteUi();
}

// JOIN VIEW: refresh the invite expiration meta in the join-roomcard.
// Called from tickUi() and also from the main interval (even if WS is offline).
function tickJoinInviteUi() {
  try {
    const meta = document.getElementById("joinRoomMeta");
    if (!meta) return;
    // Only update if visible (join screen is active)
    // Avoid offsetParent checks (can be null for some layouts); use client rects instead.
    if (!meta.getClientRects || meta.getClientRects().length === 0) return;

    // Prefer the cached bootInvite, fallback to URL invite.
    let exp = 0;
    if (typeof bootInvite !== "undefined" && bootInvite && bootInvite.exp) {
      exp = Number(bootInvite.exp) || 0;
    }
    if (!exp) {
      const inv = (typeof readInviteFromUrl === "function") ? readInviteFromUrl() : null;
      exp = inv ? Number(inv.exp || 0) : 0;
    }

    // After a successful join we clear bootInvite + URL invite.
    // If the Join card is still visible (sidebar), keep the countdown alive
    // by falling back to the active private room's expiresAt.
    if (!exp && activeRoomId) {
      const room = (Array.isArray(rooms) ? rooms : []).find(r => r && r.id === activeRoomId);
      if (room && room.visibility === "private" && room.expiresAt) {
        exp = Number(room.expiresAt) || 0;
      }
    }

    if (!exp) return;

    meta.textContent = `Expires: ${fmtInviteEnding(exp)} • Private`;
  } catch (_) {}
}


// ============================================================================
// OFFLINE ROOM LIFE (fake chat when WS is disconnected)
// ============================================================================
function startFakeRoomLife({ silentSystem = false } = {}) {
  clearChatTimers();
  if (messageListEl) messageListEl.replaceChildren();

if (!silentSystem && enteredSystemShownForRoom !== activeRoomId) {
  addMessage({ from: "system", text: "You entered the room." });
  enteredSystemShownForRoom = activeRoomId;
}  addMessage({ from: `ghost-${Math.floor(100 + Math.random() * 900)}`, text: "Anyone still here?" });
  addMessage({ from: `ghost-${Math.floor(100 + Math.random() * 900)}`, text: "Only for a moment." });


  function scheduleOther() {
    const delay = 4500 + Math.floor(Math.random() * 6000);
    otherMsgTimer = setTimeout(() => {
      if (!activeRoomId) return;
      const pool = ["This room feels quiet.", "I’ll vanish soon.", "Just now.", "No names. Just echoes.", "A small moment."];
      addMessage({ from: `ghost-${Math.floor(100 + Math.random() * 900)}`, text: pool[Math.floor(Math.random() * pool.length)] });
      scheduleOther();
    }, delay);
  }
  scheduleOther();

  function scheduleTyping() {
    const delay = 2500 + Math.floor(Math.random() * 6000);
    typingTimer = setTimeout(() => {
      if (!activeRoomId || !chatMetaEl) return;
      const spans = chatMetaEl.querySelectorAll("span");
      if (spans[0]) {
        const prev = spans[0].textContent;
        spans[0].textContent = "someone is typing…";
        setTimeout(() => { if (activeRoomId && spans[0]) spans[0].textContent = prev; }, 1200);
      }
      scheduleTyping();
    }, delay);
  }
  scheduleTyping();
}


// ============================================================================
// ENTER / EXIT ROOM
// ============================================================================
// CREATE ROOM (public + private invite)
// ============================================================================
// JOIN FLOW (private invite)
// ============================================================================
function handleWSMessage(msg) {
  if (!msg || typeof msg.t !== "string") return;

  if (msg.t === "throttle") {
    const retryMs = Number(msg.retryInMs || 0);
    const retryS = retryMs ? Math.ceil(retryMs / 1000) : 0;
    showToast(retryS ? `Slow down… wait ${retryS}s.` : "Slow down…", 900);
    return;
  }

  if (msg.t === "error") {
    const code = String(msg.code || "error");
    const retryMs = Number(msg.retryInMs || 0);
    const retryS = retryMs ? Math.ceil(retryMs / 1000) : 0;

    if (code === "bad_password") {
      showToast(retryS ? `Wrong password. Try again in ${retryS}s.` : "Wrong password.");
      return;
    }
    if (code === "bad_password_cooldown") {
      showToast(retryS ? `Wait ${retryS}s before trying again.` : "Please wait before trying again.");
      return;
    }
    if (code === "throttle_abuse") {
      showToast(retryS ? `Too fast. Wait ${retryS}s and retry.` : "Too fast. Please retry in a moment.", 1400);
      return;
    }

    showToast(`Error: ${code}`);
    return;
  }
}



// ============================================================================
// INVITE NAVIGATION (works even if app already open)
// ============================================================================
function handleInviteNavigation() {
  const inv = readInviteFromUrl();
  if (!inv) return false;

  if (inv.exp <= Date.now()) {
    showToast("Invite expired");
    clearInviteFromUrl();
    bootInvite = null;
    setActiveTab("explore");
    return true;
  }

  // If we are currently inside a room, leave it first (so UI is consistent)
  if (activeRoomId) {
    exitRoomToBrand({ skipHistory: true });
  }

  // Invite wins over auto-rejoin
  pendingAutoRejoinId = null;
  pendingAutoRejoinPayload = null;

  bootInvite = inv;
  showJoin(inv);
  return true;
}

// IMPORTANT: If user pastes / changes #invite while already on the app
window.addEventListener("hashchange", () => {
  handleInviteNavigation();
});

// If UI binder never marks ready, show a visible banner (prevents silent failures)
setTimeout(() => {
  if (!window.__GHOSTY_UI_READY__) {
    showBootBanner(
      "GhostyMsg UI didn't start",
      "A script failed to load or crashed. Open DevTools Console to see the real error."
    );
  }
}, 700);
