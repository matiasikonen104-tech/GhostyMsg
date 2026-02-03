// public/js/app.ws.js
// GhostyMsg — WebSocket + server messages (split from app-old.js)
// Load order: app.core.js -> app.ui.js -> app.ws.js

// ============================================================================
// WEBSOCKET CONNECTION STATE
// ============================================================================
// FEATURE: connection + reconnect loop
let pendingEnteredSystemMsg = false;
let ws = null;
let wsIsOpen = false;
let wsReconnectTimer = null;
let showEnteredMsgAfterJoin = false;




// ============================================================================
// WEBSOCKET CONNECT (with candidate URLs + reconnect)
// ============================================================================
// FEATURE: connect to /ws first, fallback to host, retry forever
function wsConnect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";

  const candidates = [
    `${proto}://${location.host}/ws`,
    `${proto}://${location.host}`
  ];

  let attempt = 0;

  function connectNext() {
    if (attempt >= candidates.length) {
      wsIsOpen = false;
      if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
      wsReconnectTimer = setTimeout(wsConnect, 1200);
      return;
    }

    const url = candidates[attempt++];

    try { if (ws) ws.close(); } catch (_) {}

    let opened = false;
    ws = new WebSocket(url);
    window.GM_WS = ws;

    if (DEBUG) window.ws = ws;

    const openTimeout = setTimeout(() => {
      if (!opened) {
        try { ws.close(); } catch (_) {}
        connectNext();
      }
    }, 800);

    ws.addEventListener("open", () => {
      opened = true;
      clearTimeout(openTimeout);
      wsIsOpen = true;

      // request directory immediately
      wsSend({ t: "roomsGet" });

      // refresh -> auto-rejoin immediately (without waiting rooms list)
      if (!activeRoomId) {
        const did = tryAutoRejoinImmediately();
        if (did) return;
      }

      // reconnect while in-room -> re-join on socket restore
      if (activeRoomId) {
        wsSend(buildJoinMsg(activeRoomId));
      }
    });

    ws.addEventListener("message", async (e) => {
      let msg = null;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (!msg || typeof msg.t !== "string") return;

      // Debug logging (no content logging): never print message.text
      if (DEBUG) {
        const safe = { t: msg.t };
        if (msg.roomId) safe.roomId = String(msg.roomId);
        if (msg.code) safe.code = String(msg.code);
        if (msg.kind) safe.kind = String(msg.kind);
        if (msg.from) safe.from = String(msg.from);
        if (msg.nick) safe.nick = String(msg.nick);
        if (typeof msg.retryInMs === "number") safe.retryInMs = msg.retryInMs;
        if (typeof msg.ts === "number") safe.ts = msg.ts;
        if (typeof msg.text === "string") safe.textLen = msg.text.length;
        if (Array.isArray(msg.rooms)) safe.rooms = msg.rooms.length;
        if (Array.isArray(msg.peers)) safe.peers = msg.peers.length;
        console.log("[ws<-]", safe);
      }

      // Debug helpers
      if (DEBUG) {
        window.GM_LAST_WS = msg;
        if (msg.roomId) window.GM_ROOM_ID = String(msg.roomId);
      }

      // Legacy hello support (older server)
      if (msg.t === "hello" && msg.ghost) {
        myGhostId = String(msg.ghost);
        if (DEBUG) window.myGhostId = myGhostId;
        return;
      }

      // joined sets ghost id + initial peers
      if (msg.t === "joined" && (msg.ghostId || msg.ghost)) {
        myGhostId = String(msg.ghostId || msg.ghost);
        if (DEBUG) window.myGhostId = myGhostId;

        // only apply peers if it's for our current room
        if (activeRoomId && msg.roomId && String(msg.roomId) === String(activeRoomId)) {
          applyJoinedPeers(Array.isArray(msg.peers) ? msg.peers : []);

          // Optional: server may include a nickname snapshot for existing peers.
          // This lets People sheet show nicknames immediately on join.
          if (Array.isArray(msg.peersInfo)) {
            msg.peersInfo.forEach(p => {
              if (p && p.ghostId && p.nick) rememberPeerNick(p.ghostId, p.nick, activeRoomId);
            });
          }

          // Phase 5 — start E2EE after join assigns our final ghostId.
          try {
            if (window.GM_E2EE?.isSupported?.()) {
              window.GM_E2EE.start(activeRoomId, Array.isArray(msg.peers) ? msg.peers : []);
            }
          } catch {}
        }
        // do not return; joined can coexist with other info later
      }

      // Directory sync
      if (msg.t === "rooms" && Array.isArray(msg.rooms)) {
        applyRoomsFromServer(msg.rooms);
        return;
      }
      if (msg.t === "roomUpsert" && msg.room && msg.room.id) {
        applyRoomUpsertFromServer(msg.room);
        return;
      }
      if (msg.t === "roomRemove" && msg.roomId) {
        applyRoomRemoveFromServer(String(msg.roomId));
        return;
      }

      // Room chat message (only for active room)
      if (msg.t === "msg") {
        if (!activeRoomId) return;
        if (msg.roomId && String(msg.roomId) !== String(activeRoomId)) return;
        if (msg.from && msg.nick) rememberPeerNick(msg.from, msg.nick, activeRoomId);
        addMessage({ from: msg.from, text: msg.text, nick: msg.nick });
        return;
      }

      // Phase 5 — Encrypted room message (only for active room)
      if (msg.t === "msg_e2ee") {
        if (!activeRoomId) return;
        if (msg.roomId && String(msg.roomId) !== String(activeRoomId)) return;
        if (msg.from && msg.nick) rememberPeerNick(msg.from, msg.nick, activeRoomId);

        try {
          const text = await window.GM_E2EE?.receiveMsg?.(msg);
          if (typeof text === "string" && text.length) {
            addMessage({ from: msg.from, text, nick: msg.nick });
          }
        } catch {}
        return;
      }

      // Phase 5.3 — Encrypted room message (sender-key, one ciphertext)
      if (msg.t === "msg_sk") {
        if (!activeRoomId) return;
        if (msg.roomId && String(msg.roomId) !== String(activeRoomId)) return;
        if (msg.from && msg.nick) rememberPeerNick(msg.from, msg.nick, activeRoomId);

        try {
          const text = await window.GM_E2EE?.receiveMsg?.(msg);
          if (typeof text === "string" && text.length) {
            addMessage({ from: msg.from, text, nick: msg.nick });
          }
        } catch {}
        return;
      }

      // Phase 5 — E2EE handshake
      if (msg.t === "cryptoHello" || msg.t === "cryptoHelloTo") {
        if (!activeRoomId) return;
        if (msg.roomId && String(msg.roomId) !== String(activeRoomId)) return;
        try { await window.GM_E2EE?.handleHello?.(msg); } catch {}
        return;
      }

      // Phase 5.3 — E2EE small box relay (sender keys, requests)
      if (msg.t === "e2eeBox") {
        if (!activeRoomId) return;
        if (msg.roomId && String(msg.roomId) !== String(activeRoomId)) return;
        try { await window.GM_E2EE?.handleBox?.(msg); } catch {}
        return;
      }

      // Presence updates (only for active room)
      if (msg.t === "presence") {
        if (!activeRoomId) return;
        if (msg.roomId && String(msg.roomId) !== String(activeRoomId)) return;

        if (msg.kind && msg.ghostId) {
          applyPresenceToPeers(String(msg.kind), String(msg.ghostId));
          if (msg.nick) rememberPeerNick(msg.ghostId, msg.nick, activeRoomId);

        }
        renderPeopleCount();
        return;
      }

      // Server-side room expiry
      if (msg.t === "roomExpired") {
        showToast("Room expired");
        exitRoomToBrand();
        return;
      }

      // Everything else (whisper/throttle/etc)
      handleWSMessage(msg);
    });

    ws.addEventListener("close", () => {
      wsIsOpen = false;
      clearTimeout(openTimeout);

      if (!opened) {
        connectNext();
        return;
      }

      if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
      wsReconnectTimer = setTimeout(wsConnect, 1200);
    });

    ws.addEventListener("error", () => {});
  }

  connectNext();
}

// FEATURE: safe send wrapper
function wsSend(obj) {
  if (!ws || !wsIsOpen) return false;
  try {
    const json = JSON.stringify(obj);

    // Size guard (matches server-side parser cap)
    if (json.length > CLIENT_LIMITS.maxWsJsonBytes) {
      if (DEBUG) console.warn("[ws] drop oversize", obj?.t);
      return false;
    }

    // Backpressure guard
    if (ws.bufferedAmount && ws.bufferedAmount > 256 * 1024) {
      if (DEBUG) console.warn("[ws] backpressure", ws.bufferedAmount);
      return false;
    }

    ws.send(json);
    return true;
  } catch {
    return false;
  }
}

// FEATURE: build a safe join payload (includes private room lock data)
function buildJoinMsg(roomId) {
  const rid = String(roomId || "");
  const room = rooms.find(r => r && r.id === rid);
  const ttlMs = room ? Math.max(1, Number(room.expiresAt || 0) - Date.now()) : 30 * 60 * 1000;

  const msg = {
    t: "join",
    roomId: rid,
    name: room?.name || rid,
    ttlMs,
    ghostId: myGhostId,
    // Send nickname on join so server can attach it to messages (display-only).
    nick: myNick || ""
  };

  // Private rooms: provide lockSalt/lockPwHash so server can enforce access
  if (room?.visibility === "private") {
    if (room.salt) msg.salt = String(room.salt);
    if (room.pwHash) msg.pwHash = String(room.pwHash);
  }

  return msg;
}


// ============================================================================
function enterRoom(roomId, opts = {}) {
  const { silentSystem = false } = opts;

  const room = rooms.find(r => r.id === roomId);
  if (!room) return;

  activeRoomId = roomId;

  resetRoomPeers();


  // FEATURE: persist last public room so refresh stays in-room
  persistLastRoom(room);

  setSidebarHeader(room.name, ["Ephemeral room", fmtEnding(room.expiresAt)]);
  updateLeaveButton();
  renderExplore();

  mountDrawerIfNeeded();
  setChatHeader(room);

  renderPeopleCount(); // show people count immediately (updated after joined/presence arrives)

  if (wsIsOpen) {
    clearChatTimers();
    if (messageListEl) messageListEl.replaceChildren();

    // FEATURE: Only show on manual enter — not on refresh/auto-rejoin
    // and only once per room-enter
if (!silentSystem && enteredSystemShownForRoom !== activeRoomId) {
  addMessage({ from: "system", text: "You entered the room." });
  enteredSystemShownForRoom = activeRoomId;
}
    wsSend(buildJoinMsg(activeRoomId));
  } else {
    startFakeRoomLife({ silentSystem });
  }

  syncMobileChatVisibility();
}

function exitRoomToBrand({ skipHistory = false } = {}) {
  
const leaving = activeRoomId;
activeRoomId = null;
enteredSystemShownForRoom = null;


  resetRoomPeers();

  // Phase 5 — wipe in-memory E2EE keys on leave.
  try { window.GM_E2EE?.stop?.(); } catch {}


  // FEATURE: explicit leave clears persisted last-room
  clearPersistedLastRoom();
  pendingAutoRejoinId = null;
  pendingAutoRejoinPayload = null;

  unmountDrawer();
  updateLeaveButton();
  renderExplore();
  syncMobileChatVisibility();

  setSidebarHeader("Explore", ["Ephemeral rooms", "Rooms expire automatically"]);

  // FEATURE: mobile back stack cleanup (avoid double exit)
  if (!skipHistory && isMobileLayout() && history.state?.view === "chat") {
    isProgrammaticBack = true;
    history.back();
  }

  // Tell server we left (keeps directory accurate without needing a refresh)
if (wsIsOpen && leaving) wsSend({ t: "leave", roomId: leaving });

  // Optional: refresh directory view after leaving
  if (wsIsOpen) wsSend({ t: "roomsGet" });
}


// ============================================================================
function setupComposer() {
  if (!composerSend || !composerInput) return;

  const send = async () => {
    const text = (composerInput.value || "").trim();
    if (!text || !activeRoomId) return;
    if (text.length > CLIENT_LIMITS.maxRoomText) { showToast(`Too long (max ${CLIENT_LIMITS.maxRoomText})`); return; }

    // FEATURE: online send
    if (wsIsOpen) {
      // Phase 5.1 — strict E2EE-only (no plaintext fallback)
      try {
        if (window.GM_E2EE?.isSupported?.() && window.GM_E2EE?.statusSummary?.().active) {
          const r = await window.GM_E2EE.sendChat(text);
          if (r?.ok) {
            composerInput.value = "";
            // Local echo (sender doesn't receive an encrypted box for self)
            addMessage({ from: myGhostId, text, nick: myNick || "" });
            requestAnimationFrame(() => composerInput?.focus());
            return;
          }
          if (r?.err === "alone") { showToast("Waiting for someone to join"); return; }
          if (r?.err === "not_secure" || r?.err === "not_ready") { showToast("E2EE not ready with everyone yet"); return; }
          if (r?.err === "unsupported") { showToast("E2EE unavailable in this browser"); return; }
          showToast("E2EE send failed");
          return;
        }
      } catch {}

      showToast("E2EE required");
      return;
    }

    // FEATURE: offline send -> local echo + fake responses
    composerInput.value = "";
    addMessage({ from: myGhostId, text });

    if (Math.random() > 0.55) {
      setTimeout(() => {
        if (!activeRoomId) return;
        const replies = ["mh.", "still here.", "ok.", "…", "just now."];
        addMessage({
          from: `ghost-${Math.floor(100 + Math.random() * 900)}`,
          text: replies[Math.floor(Math.random() * replies.length)]
        });
      }, 1200 + Math.floor(Math.random() * 1200));
    }

    requestAnimationFrame(() => composerInput?.focus());
  };

  composerSend.addEventListener("click", send);
  composerInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); send(); }
  });
}



// ============================================================================
// WS MESSAGE HANDLER (errors + throttle)

// ============================================================================
// BOOT (runs once; called after core + ui loaded)
// ============================================================================
(function bootOnce(){
  if (window.__GHOSTY_APP_BOOT__) return;
  window.__GHOSTY_APP_BOOT__ = true;

  // Start socket immediately (boot behavior)
  wsConnect();

  setActiveTab("explore");
  updateVisibilityUI();
  updateLeaveButton();
  syncMobileChatVisibility();

  // Seed "pendingAutoRejoin" ONLY if we are not opening an invite
  if (!readInviteFromUrl()) {
    pendingAutoRejoinPayload = readPersistedLastRoom();
    pendingAutoRejoinId = pendingAutoRejoinPayload?.id || null;
  }

  // Start with empty Explore; seed demo only if server never answers
  scheduleDemoSeedIfNeeded();
  renderExplore();

  // Keep Join invite countdown visibly moving on short TTLs (independent of WS).
  // (Runs even before WS connects, and without triggering heavy UI ticks.)
  setInterval(() => {
    if (typeof tickJoinInviteUi === "function") tickJoinInviteUi();
  }, 1000);

  // IMPORTANT: ONLY run demo tick when WS is offline.
  // (This prevents any client tick from fighting the server directory.)
  setInterval(() => {
    if (wsIsOpen) tickUi();   // online: update countdown UI only
    else tickRooms();         // offline: demo drift + expiry
  }, 3000);

  // Boot: if opened with an invite (and works if you paste invite while already here)
  handleInviteNavigation();

  // Boot: create a local shell so the room exists even before directory arrives.
  // (The actual enter happens on ws "open" via tryAutoRejoinImmediately, and is SILENT.)
  if (!readInviteFromUrl() && pendingAutoRejoinPayload) {
    ensureRoomForAutoRejoin(pendingAutoRejoinPayload);
  }
})();
