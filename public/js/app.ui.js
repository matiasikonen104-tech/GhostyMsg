// public/js/app.ui.js
// GhostyMsg — UI + DOM (split from app-old.js)
// Load order: app.core.js -> app.ui.js -> app.ws.js

// ============================================================================
// DOM REFS
// ============================================================================
// NOTE: When you modularize later, treat this section like "dom.js".
// It should only select elements and never contain logic.

// ---------------- Sidebar Tabs / Views ----------------
const sidebarTabs = document.querySelectorAll(".sidebar-tabs .tab");
const exploreView = document.getElementById("exploreView");
const createView = document.getElementById("createView");
const exploreRoomList = document.getElementById("exploreRoomList");

// ---------------- Explore: search ----------------
// FEATURE: Explore search (text filter + meta + clear button)
const roomSearch = document.getElementById("roomSearch");
const roomSearchClear = document.getElementById("roomSearchClear");
const searchMeta = document.getElementById("searchMeta");

// ---------------- Join view (private invites) ----------------
// FEATURE: Join screen shown when #invite=... is present
const joinView = document.getElementById("joinView");
const joinRoomName = document.getElementById("joinRoomName");
const joinRoomMeta = document.getElementById("joinRoomMeta");
const joinPasswordInput = document.getElementById("joinPasswordInput");
const joinNickInput = document.getElementById("joinNickInput");
const joinRoomBtn = document.getElementById("joinRoomBtn");
const joinCancelBtn = document.getElementById("joinCancelBtn");
const joinHint = document.getElementById("joinHint");

// ---------------- Join UI cooldown (wrong password backoff) ----------------
// Keeps UX calm and prevents mash-spam. Purely client-side; no storage.
let joinBadPwCount = 0;
let joinBadPwUntil = 0;
let joinBadPwTimer = null;

function joinCooldownRemainingMs() {
  const rem = Number(joinBadPwUntil || 0) - Date.now();
  return rem > 0 ? rem : 0;
}

function clearJoinCooldownTimer() {
  if (joinBadPwTimer) {
    clearInterval(joinBadPwTimer);
    joinBadPwTimer = null;
  }
}

function renderJoinCooldown() {
  const rem = joinCooldownRemainingMs();
  if (rem <= 0) {
    clearJoinCooldownTimer();
    joinBadPwUntil = 0;
    // restore normal enable/disable state
    try { syncJoinBtnEnabled(); } catch (_) {}
    if (joinHint) joinHint.textContent = "Required.";
    return;
  }
  const s = Math.ceil(rem / 1000);
  if (joinHint) joinHint.textContent = `Wait ${s}s before trying again.`;
  if (joinRoomBtn) joinRoomBtn.disabled = true;
}

function startJoinCooldownTimer() {
  clearJoinCooldownTimer();
  joinBadPwTimer = setInterval(renderJoinCooldown, 250);
  renderJoinCooldown();
}

function resetJoinPwCooldown() {
  joinBadPwCount = 0;
  joinBadPwUntil = 0;
  clearJoinCooldownTimer();
}

function noteJoinBadPassword() {
  joinBadPwCount = (joinBadPwCount || 0) + 1;
  const exp = Math.min(joinBadPwCount - 1, 4);
  const delayMs = Math.min(15_000, 1000 * (2 ** exp));
  joinBadPwUntil = Date.now() + delayMs;
  startJoinCooldownTimer();
  return delayMs;
}

// ---------------- Password toggles (eye) ----------------
// FEATURE: password show/hide helper
const toggleCreatePassword = document.getElementById("toggleCreatePassword");
const toggleJoinPassword = document.getElementById("toggleJoinPassword");

// ---------------- Sidebar header ----------------
const sidebarRoomName = document.getElementById("sidebarRoomName");
const sidebarRoomMeta = document.getElementById("sidebarRoomMeta");

// ---------------- Footer actions ----------------
// FEATURE: bottom sheet actions (Security / Reset / Clear / Leave)
const footerButtons = document.querySelectorAll(".sidebar-footer .footer-action[data-action]");
const leaveBtn = document.querySelector('.sidebar-footer .footer-action[data-action="leave"]');

// ---------------- Sheet refs (bottom modal sheet) ----------------
// FEATURE: generic sheet used by footer actions
const sheet = document.getElementById("sidebarSheet");
const sheetTitle = document.getElementById("sheetTitle");
const sheetBody = document.getElementById("sheetBody");
const sheetActions = document.getElementById("sheetActions");
const sheetClose = document.getElementById("sheetClose");
const sheetBackdrop = document.getElementById("sheetBackdrop");

// ---------------- Chat refs ----------------
// FEATURE: Chat drawer is mounted/unmounted from a <template>
const chatPanel = document.getElementById("chatPanel");
const drawerTemplate = document.getElementById("chatDrawerTemplate");

// ---------------- Create view refs ----------------
// FEATURE: Create public/private room + expiry + tor toggle
const roomNameInput = document.getElementById("roomNameInput");
const nickInput = document.getElementById("nickInput");
const privatePasswordSection = document.getElementById("privatePasswordSection");
const privatePasswordInput = document.getElementById("privatePasswordInput");
const privatePasswordNote = document.getElementById("privatePasswordNote");
const openRoomBtn = document.getElementById("openRoomBtn");
const visibilityButtons = document.querySelectorAll(".segment-btn[data-visibility]");
const visibilityNote = document.getElementById("visibilityNote");
const torToggle = document.getElementById("torToggle");
const expiryChips = document.getElementById("expiryChips");

// ---------------- Private invite UI ----------------
// FEATURE: for private room creation (invite link + copy + regenerate)
const privateLinkSection = document.getElementById("privateLinkSection");
const privateLinkInput = document.getElementById("privateLinkInput");
const copyPrivateLinkBtn = document.getElementById("copyPrivateLinkBtn");
const regenerateLinkBtn = document.getElementById("regenerateLinkBtn");

// ---------------- Toast ----------------
// FEATURE: short transient notifications
const toastContainer = document.getElementById("toastContainer");



function renderPeopleCount() {
  if (!chatMetaEl) return;

  let btn = chatMetaEl.querySelector("#chatPeopleBtn");
  if (!btn) {
    btn = document.createElement("button");
    btn.type = "button";
    btn.id = "chatPeopleBtn";
    btn.className = "chat-people-btn";
    btn.setAttribute("aria-label", "People in room");

    const img = document.createElement("img");
    img.src = "icons/outline/users.svg";
    img.alt = "";
    img.className = "chat-people-icon";

    const count = document.createElement("span");
    count.className = "chat-people-count";
    count.textContent = "1";

    btn.appendChild(img);
    btn.appendChild(count);

    chatMetaEl.appendChild(btn);
  }

  // Mobile: ensure the click handler is always bound (the header is remounted).
  // Also stop propagation so the chat drawer/header handlers don't swallow the tap.
  if (!btn.dataset.peopleBound) {
    // On some mobile browsers, "click" can be delayed or swallowed when the header
    // area is inside a draggable drawer. Bind pointerup/touchend as well.
    const handler = (e) => {
      try { e.preventDefault(); } catch (_) {}
      try { e.stopPropagation(); } catch (_) {}
      openPeopleSheet();
    };
    btn.addEventListener("pointerup", handler, { passive: false });
    btn.addEventListener("touchend", handler, { passive: false });
    btn.addEventListener("click", handler);
    btn.dataset.peopleBound = "1";
  }

  const n = Math.max(1, roomPeerIds.size || 1);

  const countEl = btn.querySelector(".chat-people-count");
  if (countEl) countEl.textContent = String(n);

  // Keep the "here now" label synced (mobile invite joins often start from placeholder room.hereNow)
  const labelEl = chatMetaEl.querySelector("#chatHereNowLabel");
  if (labelEl) labelEl.textContent = `${n} here now`;
}


function openPeopleSheet() {
  // In some mobile flows, activeRoomId can briefly be null even though we have presence.
  // Still allow opening the sheet using the current roomPeerIds snapshot.

  // Mobile: show People inside the chat view (modal) so you don't leave the room.
  // FORCE: don't rely on body classes (they can be out of sync on some mobile flows).
  const inRoom = !!activeRoomId || (roomPeerIds && roomPeerIds.size > 0);
  const chatMounted = !!chatDrawer || !!document.getElementById("chatDrawer");
  if (isMobileLayout() && inRoom && chatMounted) {
    const list = [...roomPeerIds]
      .map(String)
      .filter((id) => id && id !== "system" && id !== myGhostId)
      .sort();
    // Defer one frame so any layout transition completes before measuring/painting.
    requestAnimationFrame(() => openChatPeopleModal(list));
    return;
  }

  const list = [...roomPeerIds]
    .map(String)
    .filter(id => id && id !== "system" && id !== myGhostId)
    .sort();

  // render directly into the EXISTING generic sheet
  if (sheetTitle) sheetTitle.textContent = "People";

  if (sheetBody) {
    sheetBody.replaceChildren();

    if (!list.length) {
      const d = document.createElement("div");
      d.textContent = "Just you (for now).";
      sheetBody.appendChild(d);
    } else {
      list.forEach(id => {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "people-row";
        // Prefer nickname (if known), fall back to ghost id.
        row.textContent = displayNameForPeer(id);
        // Keep the raw ghost id accessible.
        row.title = id;

        // light inline style if you don’t add CSS
        row.style.width = "100%";
        row.style.textAlign = "left";
        row.style.padding = "10px 12px";
        row.style.margin = "6px 0";
        row.style.borderRadius = "10px";
        row.style.border = "1px solid rgba(255,255,255,0.08)";
        row.style.background = "rgba(255,255,255,0.03)";
        row.style.cursor = "pointer";


        sheetBody.appendChild(row);
      });
    }
  }

  if (sheetActions) {
    sheetActions.replaceChildren();
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "sheet-action";
    closeBtn.textContent = "Close";
    closeBtn.addEventListener("click", closeSheet);
    sheetActions.appendChild(closeBtn);
  }

  if (sheetBackdrop) sheetBackdrop.hidden = false;
  if (sheet) {
    sheet.classList.add("is-open");
    sheet.setAttribute("aria-hidden", "false");
  }
}



// ---------------- Mobile People modal (in-chat) ----------------
// FEATURE: On mobile, opening the People list should not pull the user "out" of the chat view.
// We render a lightweight modal over the chat drawer instead of using the sidebar sheet.
let chatPeopleModal = null;
let chatPeopleBackdrop = null;
let chatPeopleTitleEl = null;
let chatPeopleBodyEl = null;

function ensureChatPeopleModal() {
  if (chatPeopleModal) return;

  chatPeopleBackdrop = document.createElement("div");
  chatPeopleBackdrop.id = "chatPeopleBackdrop";
  chatPeopleBackdrop.hidden = true;
  chatPeopleBackdrop.style.position = "fixed";
  chatPeopleBackdrop.style.inset = "0";
  chatPeopleBackdrop.style.background = "rgba(0,0,0,0.55)";
  chatPeopleBackdrop.style.zIndex = "9998";

  chatPeopleModal = document.createElement("div");
  chatPeopleModal.id = "chatPeopleModal";
  chatPeopleModal.hidden = true;
  chatPeopleModal.style.position = "fixed";
  chatPeopleModal.style.left = "0";
  chatPeopleModal.style.right = "0";
  chatPeopleModal.style.bottom = "0";
  chatPeopleModal.style.maxHeight = "70vh";
  chatPeopleModal.style.overflow = "auto";
  chatPeopleModal.style.zIndex = "9999";
  chatPeopleModal.style.background = "var(--bg-sidebar, #121212)";
  chatPeopleModal.style.borderTop = "1px solid rgba(255,255,255,0.10)";
  chatPeopleModal.style.borderRadius = "16px 16px 0 0";
  chatPeopleModal.style.boxShadow = "0 -10px 30px rgba(0,0,0,0.35)";
  chatPeopleModal.style.padding = "12px";

  const header = document.createElement("div");
  header.style.display = "flex";
  header.style.alignItems = "center";
  header.style.justifyContent = "space-between";
  header.style.gap = "10px";
  header.style.marginBottom = "10px";

  chatPeopleTitleEl = document.createElement("div");
  chatPeopleTitleEl.textContent = "People";
  chatPeopleTitleEl.style.fontWeight = "700";
  chatPeopleTitleEl.style.fontSize = "16px";
  chatPeopleTitleEl.style.color = "var(--text-primary, #D1D1D1)";

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "icon-btn";
  closeBtn.setAttribute("aria-label", "Close");

  const closeIcon = document.createElement("img");
  closeIcon.src = "icons/outline/x-mark.svg";
  closeIcon.alt = "";
  closeBtn.appendChild(closeIcon);

  // Slightly smaller than the default icon button
  closeBtn.style.width = "40px";
  closeBtn.style.height = "40px";

  chatPeopleBodyEl = document.createElement("div");

  header.appendChild(chatPeopleTitleEl);
  header.appendChild(closeBtn);

  chatPeopleModal.appendChild(header);
  chatPeopleModal.appendChild(chatPeopleBodyEl);

  const close = () => closeChatPeopleModal();
  closeBtn.addEventListener("click", close);
  chatPeopleBackdrop.addEventListener("click", close);

  document.body.appendChild(chatPeopleBackdrop);
  document.body.appendChild(chatPeopleModal);
}

function openChatPeopleModal(list) {
  ensureChatPeopleModal();

  // Title
  const n = Math.max(1, roomPeerIds.size || 1);
  if (chatPeopleTitleEl) chatPeopleTitleEl.textContent = `People (${n})`;

  // Body
  if (chatPeopleBodyEl) {
    chatPeopleBodyEl.replaceChildren();

    if (!list.length) {
      const d = document.createElement("div");
      d.textContent = "Just you (for now).";
      d.style.color = "var(--text-secondary, #B8B8B8)";
      d.style.padding = "6px 2px 12px";
      chatPeopleBodyEl.appendChild(d);
    } else {
      list.forEach((id) => {
        const row = document.createElement("div");
        row.className = "people-row";
        row.textContent = displayNameForPeer(id);
        row.title = id;

        row.style.width = "100%";
        row.style.textAlign = "left";
        row.style.padding = "10px 12px";
        row.style.margin = "6px 0";
        row.style.borderRadius = "10px";
        row.style.border = "1px solid rgba(255,255,255,0.08)";
        row.style.background = "rgba(255,255,255,0.03)";
        row.style.color = "var(--text-primary, #D1D1D1)";

        // No navigation; keep user in chat. (PM UI may be removed.)
        row.addEventListener("click", () => {
          closeChatPeopleModal();
        });

        chatPeopleBodyEl.appendChild(row);
      });
    }
  }

  if (chatPeopleBackdrop) chatPeopleBackdrop.hidden = false;
  if (chatPeopleModal) chatPeopleModal.hidden = false;
}

function closeChatPeopleModal() {
  if (chatPeopleBackdrop) chatPeopleBackdrop.hidden = true;
  if (chatPeopleModal) chatPeopleModal.hidden = true;
}

// ---------------- Explore search/filter state ----------------
// FEATURE: Explore search
let exploreQuery = "";
let exploreSearchTimer = null;


// ---------------- Directory sync flags ----------------
// FEATURE: server directory vs offline demo rooms
let serverDirectoryReady = false;
let demoSeedTimer = null;

// ---------------- Invite state ----------------
// FEATURE: Invite payload held during boot/join view
let bootInvite = null;

// ---------------- Auto rejoin state ----------------
// FEATURE: sessionStorage-based auto rejoin for LAST PUBLIC room (not private)
const LAST_ROOM_KEY = "ghosty_last_room_v1"; // sessionStorage
let pendingAutoRejoinId = null;
// NEW FEATURE: store full payload so we can rejoin even if directory is empty
let pendingAutoRejoinPayload = null;

// ---------------- Utility normalize ----------------
function norm(s) { return String(s || "").toLowerCase().trim(); }


// ============================================================================
// IMPORTANT: sync from DOM active button at load time
let createVisibility = "private";

// Private-only: public rooms are disabled
// FEATURE: expiry selection (minutes)
let createExpiryMin = 1440;

// FEATURE: invite payload (private-only; used to build link + validate join)
let invitePayload = null;


// ============================================================================
// CHAT DRAWER RUNTIME REFS (set when mounted)
// ============================================================================
// FEATURE: chat drawer exists only in-room; mounted from template
let chatDrawer = null;
let drawerHandle = null;
let messageListEl = null;
let composerInput = null;
let composerSend = null;
let chatRoomNameEl = null;
let chatMetaEl = null;
let chatViewEl = null;
let peopleBarEl = null;




// ============================================================================
// UI HELPERS (mobile layout, scroll lock, history)
// ============================================================================
// NOTE: This becomes "ui/helpers.js" later.

function isMobileLayout() {
  return window.matchMedia && window.matchMedia("(max-width: 900px)").matches;
}

// Private rooms: build an invite payload from local room state so users can
// copy/share the link after they have entered the room (mobile-first flow).
function invitePayloadFromRoom(room) {
  if (!room || room.visibility !== "private") return null;
  if (!room.id || !room.salt || !room.pwHash) return null;
  return {
    v: 1,
    rid: String(room.id),
    name: String(room.name || "Private room"),
    exp: Number(room.expiresAt || Date.now() + 60_000),
    net: String(room.network || "standard"),
    salt: String(room.salt),
    pwHash: String(room.pwHash)
  };
}

function renderRoomInviteControls(room) {
  if (!chatMetaEl) return;

  // remove old controls (if any)
  const old = chatMetaEl.querySelector("#chatInviteControls");
  if (old) old.remove();

  const payload = invitePayloadFromRoom(room);
  if (!payload) return;

  const link = buildInviteLink(payload);

  const wrap = document.createElement("span");
  wrap.id = "chatInviteControls";
  wrap.className = "chat-invite";

  const label = document.createElement("span");
  label.className = "chat-invite-label";
  label.textContent = "Invite";
  wrap.appendChild(label);

  // Single-button policy: always copy (reliable everywhere).
  // If you later want Share too, we can add it behind a long-press or a menu.
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "chat-invite-btn";
  copyBtn.setAttribute("aria-label", "Copy invite link");

  const copyIcon = document.createElement("img");
  copyIcon.src = "icons/outline/clipboard-document.svg";
  copyIcon.alt = "";
  copyBtn.appendChild(copyIcon);

  copyBtn.addEventListener("click", async () => {
    const ok = await copyText(link);
    if (!ok) {
      // Last-resort fallback that works even when Clipboard APIs are blocked.
      try { window.prompt("Copy invite link:", link); } catch (_) {}
    }
  });

  wrap.appendChild(copyBtn);

  chatMetaEl.appendChild(wrap);
}
function setBodyScrollLocked(locked) {
  document.documentElement.classList.toggle("scroll-locked", locked);
  document.body.classList.toggle("scroll-locked", locked);
}
function syncMobileChatVisibility() {
  const inRoom = !!activeRoomId;
  const mobile = isMobileLayout();

  document.body.classList.toggle("is-mobile-chat", mobile && inRoom);
  setBodyScrollLocked(mobile && inRoom);

  // FEATURE: mobile back button should leave room (history state = {view:"chat"})
  if (mobile && inRoom) {
    const state = history.state;
    if (!state || state.view !== "chat") history.pushState({ view: "chat" }, "", "#chat");
  }
}

window.addEventListener("popstate", (event) => {
  if (isProgrammaticBack) { isProgrammaticBack = false; return; }
  if (activeRoomId && (!event.state || event.state.view !== "chat")) {
    exitRoomToBrand({ skipHistory: true });
  }
});

window.addEventListener("resize", () => {
  syncMobileChatVisibility();

  if (activeRoomId && chatDrawer) {
    if (isMobileLayout()) chatDrawer.style.removeProperty("--drawer-h");
    else if (!chatDrawer.style.getPropertyValue("--drawer-h")) chatDrawer.style.setProperty("--drawer-h", "52vh");
  }
});


// ============================================================================
// TOAST
// ============================================================================
function showToast(text, ms = 1100) {
  if (!toastContainer) return;
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = String(text || "");
  toastContainer.appendChild(t);
  setTimeout(() => { try { t.remove(); } catch (_) { } }, ms);
}


// ============================================================================
// SIDEBAR HEADER
// ============================================================================
let __nickRowEl = null;
let __nickLabelEl = null;
let __nickEditBtnEl = null;

function ensureNickRow() {
  // Nickname is chosen in the Create/Join form (no header edit/prompt).
  return;
}

function syncNickUI() {
  try {
    if (nickInput) nickInput.value = myNick ? String(myNick) : "";
    if (joinNickInput && !String(joinNickInput.value || "").trim()) {
      joinNickInput.value = myNick ? String(myNick) : "";
    }
  } catch (_) {}
}

function setSidebarHeader(title, metaLines) {
  if (sidebarRoomName) sidebarRoomName.textContent = title;
  if (!sidebarRoomMeta) return;

  sidebarRoomMeta.replaceChildren();
  (metaLines || []).forEach(line => {
    const div = document.createElement("div");
    div.textContent = line;
    sidebarRoomMeta.appendChild(div);
  });

  ensureNickRow();
  syncNickUI();
}
function updateLeaveButton() {
  if (!leaveBtn) return;
  const inRoom = !!activeRoomId;
  leaveBtn.disabled = !inRoom;
  leaveBtn.setAttribute("aria-disabled", String(!inRoom));
}


// ============================================================================
// SHEET (generic bottom sheet used by footer actions)
// ============================================================================
function openSheet({ title, contentLines = [], actions = [] }) {
  if (sheetTitle) sheetTitle.textContent = title;

  if (sheetBody) {
    sheetBody.replaceChildren();
    contentLines.forEach(line => {
      const d = document.createElement("div");
      d.textContent = String(line);
      sheetBody.appendChild(d);
    });
  }

  if (sheetActions) {
    sheetActions.replaceChildren();
    actions.forEach(a => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `sheet-action${a.danger ? " is-danger" : ""}`;
      btn.textContent = a.label;
      btn.addEventListener("click", a.onClick);
      sheetActions.appendChild(btn);
    });
  }

  if (sheetBackdrop) sheetBackdrop.hidden = false;
  if (sheet) {
    sheet.classList.add("is-open");
    sheet.setAttribute("aria-hidden", "false");
  }
}
function closeSheet() {
  if (sheet) {
    sheet.classList.remove("is-open");
    sheet.setAttribute("aria-hidden", "true");
  }
  if (sheetBackdrop) sheetBackdrop.hidden = true;
}
if (sheetClose) sheetClose.addEventListener("click", closeSheet);
if (sheetBackdrop) sheetBackdrop.addEventListener("click", closeSheet);


// ============================================================================
// FOOTER ACTIONS (Security / Reset / Clear / Leave)
// ============================================================================
footerButtons.forEach(btn => {
  btn.addEventListener("click", () => {
    const action = btn.getAttribute("data-action");

    // FEATURE: Security sheet (static content)
    if (action === "security") {
      const lines = [
        "No accounts. No profiles.",
        "Rooms expire automatically.",
        "No server message history.",
        "Local settings may exist on this device.",
      ];

      // Phase 5 — E2EE status (content encryption)
      try {
        const s = window.GM_E2EE?.statusSummary?.();
        if (s?.supported) {
          const label = s.active
            ? `E2EE: ON (${s.securePeers}/${s.peers} peers secured • Sender keys ${s.senderSecurePeers || 0}/${s.peers})`
            : "E2EE: starting…";
          lines.unshift(label);
          lines.splice(1, 0, "Strict: no plaintext fallback • rekeys on join/leave");

          // Curve preference
          if (s.preferredAlg) {
            const note = s.x25519 ? `${s.preferredAlg} preferred (fallback P-256)` : "P-256 only";
            lines.splice(2, 0, `Curve: ${note}`);
          }

          lines.push("", "Verify codes out-of-band to reduce MitM risk:");
          const peers = window.GM_E2EE?.peerSecurityList?.() || [];
          for (const p of peers) {
            const gid = String(p?.ghostId || "");
            if (!gid) continue;
            const alg = p?.alg ? ` [${p.alg}]` : "";
            const fp = p?.fp ? String(p.fp) : "pending…";
            const sk = p?.sender ? "sk ok" : "sk pending";
            lines.push(`${gid}${alg}: ${fp} • ${sk}`);
          }
        } else {
          lines.unshift("E2EE: unavailable (no WebCrypto)");
        }
      } catch {}

      openSheet({
        title: "Security",
        contentLines: lines,
        actions: [{ label: "Close", onClick: closeSheet }]
      });
      return;
    }

    // FEATURE: Reset identity (local only), then re-join with new ghostId
    if (action === "reset") {
      openSheet({
        title: "Reset ID",
        contentLines: ["Your current presence will fade.", "A new one will appear."],
        actions: [
          { label: "Cancel", onClick: closeSheet },
          {
            label: "Confirm",
            onClick: () => {
              myGhostId = resetIdentity();
              if (DEBUG) window.myGhostId = myGhostId;
              closeSheet();
              showToast("Reset");

              // re-join with full payload so server keeps correct metadata
              if (wsIsOpen && activeRoomId) {
                const room = rooms.find(r => r.id === activeRoomId);
                wsSend(buildJoinMsg(activeRoomId));
              }
            }
          }
        ]
      });
      return;
    }

    // FEATURE: Clear local traces + reset to demo/offline state (then request directory)
    if (action === "clear") {
      openSheet({
        title: "Clear local data",
        contentLines: ["Removes local traces from this device."],
        actions: [
          { label: "Cancel", onClick: closeSheet },
          {
            label: "Confirm",
            onClick: () => {
              try { sessionStorage.clear(); } catch (_) { }
              try { localStorage.clear(); } catch (_) { }
              clearPersistedLastRoom();
              pendingAutoRejoinId = null;
              pendingAutoRejoinPayload = null;

              myGhostId = loadIdentity();
              if (DEBUG) window.myGhostId = myGhostId;
              activeRoomId = null;

              rooms = [];
              serverDirectoryReady = false;
              scheduleDemoSeedIfNeeded();

              renderExplore();
              exitRoomToBrand({ skipHistory: true });
              closeSheet();
              showToast("Cleared");

              // ask server again
              if (wsIsOpen) wsSend({ t: "roomsGet" });
            }
          }
        ]
      });
      return;
    }

    // FEATURE: Leave current room (explicit leave clears auto-rejoin)
    if (action === "leave") {
      if (!activeRoomId) return;
      openSheet({
        title: "Leave room",
        contentLines: ["Leave this moment.", "You can always return to Create."],
        actions: [
          { label: "Cancel", onClick: closeSheet },
          { label: "Leave", danger: true, onClick: () => { exitRoomToBrand(); closeSheet(); } }
        ]
      });
      return;
    }
  });
});


// ============================================================================
// TABS / VIEWS (Explore vs Create vs Join)
// ============================================================================
function hideAllSidebarViews() {
  if (exploreView) exploreView.hidden = true;
  if (createView) createView.hidden = true;
  if (joinView) joinView.hidden = true;
}

function setActiveTab(which) {
  // Create-only UI: always show Create
  which = "create";

  sidebarTabs.forEach(t => {
    const tab = t.getAttribute("data-tab");
    t.classList.toggle("is-active", tab === "create");
  });

  hideAllSidebarViews();
  if (createView) createView.hidden = false;

  // Header copy + nickname row
  setSidebarHeader("Create", ["Invite-only room", "Share link + password"]);

  // Private-only behavior
  createVisibility = "private";
  updateVisibilityUI();
}

sidebarTabs.forEach(btn => {
  btn.addEventListener("click", () => setActiveTab("create"));
});

// ============================================================================
// NICKNAME INPUT (Create view)
// ============================================================================
function initNickInput() {
  if (!nickInput) return;

  // initial fill (may be overwritten later by ensureNick())
  nickInput.value = myNick ? String(myNick) : "";

  const apply = () => {
    const n = sanitizeNick(nickInput.value);
    if (!n) {
      // keep previous (required)
      nickInput.value = myNick ? String(myNick) : "";
      showToast("Nickname must be 3–18 chars");
      return;
    }
    setNick(n);
    syncNickUI();

    // Update server-side nick for presence + future messages
    if (wsIsOpen && activeRoomId) {
      try { wsSend(buildJoinMsg(activeRoomId)); } catch (_) {}
    }
  };

  nickInput.addEventListener("change", apply);
  nickInput.addEventListener("blur", apply);
  nickInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      nickInput.blur();
    }
  });
}

initNickInput();



// ============================================================================
// EXPLORE RENDER
// ============================================================================
function renderExplore() {
  if (!exploreRoomList) return;
  exploreRoomList.replaceChildren();

  const { list, total, q } = getExploreRoomsFiltered();
  updateSearchMetaUI(list.length, total, q);
  syncSearchClearBtn();

  list.forEach(room => {
    const item = document.createElement("div");
    item.className = "room-item";
    if (room.id === activeRoomId) item.classList.add("is-active");

    const titleRow = document.createElement("div");
    titleRow.className = "room-title-row";

    const title = document.createElement("div");
    title.className = "room-title";
    title.textContent = room.name;

    titleRow.appendChild(title);

    const info = document.createElement("div");
    info.className = "room-info";

    const s1 = document.createElement("span");
    s1.textContent = `${room.hereNow} here now`;

    const sep1 = document.createElement("span");
    sep1.textContent = "•";

    const s2 = document.createElement("span");
    s2.textContent = fmtEnding(room.expiresAt);
    info.appendChild(s1);
    info.appendChild(sep1);
    info.appendChild(s2);

    item.appendChild(titleRow);
    item.appendChild(info);

    // FEATURE: enter on click
    item.addEventListener("click", () => enterRoom(room.id));
    exploreRoomList.appendChild(item);
  });
}


// ============================================================================
// CHAT DRAWER (mount/unmount + timers)
// ============================================================================

// ✅ Make sure this exists up in your "CHAT DRAWER RUNTIME REFS" section:
// let peopleBarEl = null;

function clearChatTimers() {
  if (typingTimer) clearTimeout(typingTimer);
  if (otherMsgTimer) clearTimeout(otherMsgTimer);
  fadeTimers.forEach(t => clearTimeout(t));
  fadeTimers = [];
  typingTimer = null;
  otherMsgTimer = null;
}

function mountDrawerIfNeeded() {
  // FEATURE: chat drawer exists only when in a room
  if (chatDrawer || !drawerTemplate || !chatPanel) return;

  const node = drawerTemplate.content.firstElementChild.cloneNode(true);
  chatPanel.appendChild(node);

  // Acquire refs from newly mounted DOM
  chatDrawer = document.getElementById("chatDrawer");
  drawerHandle = document.getElementById("drawerHandle");
  chatViewEl = chatDrawer.querySelector(".chat-view");
  chatRoomNameEl = chatDrawer.querySelector(".chat-room-name");

  // NOTE: chat-meta contains #peopleBar in your HTML
  chatMetaEl = chatDrawer.querySelector(".chat-meta");
  peopleBarEl = chatDrawer.querySelector("#peopleBar");

  messageListEl = chatDrawer.querySelector(".message-list");
  composerInput = chatDrawer.querySelector(".composer-input");
  composerSend = chatDrawer.querySelector(".composer-send");


  // FEATURE: back button leaves room (mobile + desktop)
  const backBtn = chatDrawer.querySelector(".chat-back");
  if (backBtn) backBtn.addEventListener("click", () => exitRoomToBrand());

  // Setup per-drawer handlers
  setupComposer();
  setupDrawerResize();
  setupQuickReactions();

  requestAnimationFrame(() => composerInput?.focus());
}

function unmountDrawer() {
  // Ensure in-chat modals are closed when leaving the room.
  closeChatPeopleModal();
  if (!chatDrawer) return;
  clearChatTimers();

  closeReactionPopover();

  try { chatDrawer.remove(); } catch (_) { }

  // Clear all refs
  chatDrawer = null;
  drawerHandle = null;
  chatRoomNameEl = null;
  chatMetaEl = null;
  peopleBarEl = null; // ✅ IMPORTANT
  messageListEl = null;
  composerInput = null;
  composerSend = null;
  chatViewEl = null;
}


// ============================================================================
// CHAT HEADER (room name + meta)
// ============================================================================
function setChatHeader(room) {
  if (chatRoomNameEl) chatRoomNameEl.textContent = room.name;

  if (!chatMetaEl) return;
  chatMetaEl.replaceChildren();

  const a = document.createElement("span");
  a.id = "chatHereNowLabel";

  const n = Math.max(1, roomPeerIds.size || room.hereNow || 1);
  a.textContent = `${n} here now`;

  const b = document.createElement("span");
  b.textContent = fmtEnding(room.expiresAt);

  chatMetaEl.appendChild(a);
  chatMetaEl.appendChild(b);

  // ✅ keep people button visible
  renderPeopleCount();

  // ✅ private rooms: copy/share invite link from inside the room
  renderRoomInviteControls(room);
}



// ============================================================================
// ROOM MESSAGES (ephemeral DOM-only display)
// ============================================================================
function addMessage({ from, text, nick }) {
  if (!messageListEl) return;

  const msg = document.createElement("div");
  msg.className = "message";
  msg.dataset.from = String(from || "");

  const fromEl = document.createElement("span");
  fromEl.className = "ghost-id";
  const label = (from === "system") ? "system" : (nick ? String(nick) : String(from));
  fromEl.textContent = label;
  if (from && from !== "system") fromEl.title = String(from);

  const p = document.createElement("p");
  p.textContent = String(text);

  // FEATURE: quick reaction opener
  const reactOpen = document.createElement("button");
  reactOpen.type = "button";
  reactOpen.className = "message-react-open";
  reactOpen.textContent = "+";
  reactOpen.setAttribute("aria-label", "React");

  const reactions = document.createElement("div");
  reactions.className = "msg-reactions";

  msg.appendChild(reactOpen);
  msg.appendChild(fromEl);
  msg.appendChild(p);
  msg.appendChild(reactions);

  messageListEl.appendChild(msg);

  requestAnimationFrame(() => { messageListEl.scrollTop = messageListEl.scrollHeight; });

  // FEATURE: message fade + removal timers (no history)
  const fadeAfter = 6500 + Math.floor(Math.random() * 2500);
  const removeAfter = fadeAfter + 3500;

  const t1 = setTimeout(() => msg.classList.add("message-fade"), fadeAfter);
  const t2 = setTimeout(() => {
    if (openReactPopoverFor === msg) closeReactionPopover();
    msg.remove();
  }, removeAfter);
  fadeTimers.push(t1, t2);
}


// ============================================================================
function createRoomNameAuto() {
  const a = ["Silent", "Ash", "Void", "Drift", "Gloom", "Wisp", "Hush", "Night"];
  const b = String(Math.floor(Math.random() * 1000)).padStart(3, "0");
  return `${a[Math.floor(Math.random() * a.length)]}-${b}`;
}

function addRoom({ id, visibility, network, name, ttlMs, expiresAt, pwHash, salt }) {
  // FEATURE: local room creation (public local demo or private local)
  const room = {
    id: id || `r_${randomKey(6)}`,
    name: name || createRoomNameAuto(),
    hereNow: 1 + Math.floor(Math.random() * 6),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : (Date.now() + ttlMs),
    network,
    visibility,
    pwHash: pwHash || null,
    salt: salt || null,
    _src: "local"
  };
  rooms.unshift(room);
  renderExplore();
  return room;
}

// FEATURE: password eye toggle (Create + Join)
function setupPasswordEye(btn, input) {
  if (!btn || !input) return;
  // Ensure we use SVG icons (from /public/icons)
  const ensureImg = () => {
    let img = btn.querySelector('img');
    if (!img) {
      btn.textContent = "";
      img = document.createElement('img');
      img.alt = "";
      btn.appendChild(img);
    }
    return img;
  };
  const setIcon = () => {
    const img = ensureImg();
    const isHiddenNow = input.type === "password";
    img.src = isHiddenNow ? "icons/outline/eye.svg" : "icons/outline/eye-slash.svg";
    btn.setAttribute("aria-label", isHiddenNow ? "Show password" : "Hide password");
  };

  // initial state
  setIcon();
  btn.addEventListener("click", () => {
    const isHidden = input.type === "password";
    input.type = isHidden ? "text" : "password";
    setIcon();
    input.focus();
  });
}
setupPasswordEye(toggleCreatePassword, privatePasswordInput);
setupPasswordEye(toggleJoinPassword, joinPasswordInput);

// FEATURE: expiry chip selection (minutes)
if (expiryChips) {
  expiryChips.addEventListener("click", (e) => {
    const btn = e.target.closest(".chip");
    if (!btn) return;
    const v = Number(btn.getAttribute("data-exp-min"));
    if (!Number.isFinite(v) || v <= 0) return;

    createExpiryMin = v;
    expiryChips.querySelectorAll(".chip").forEach(c => c.classList.remove("is-active"));
    btn.classList.add("is-active");

    // FEATURE: changing expiry invalidates existing private invite payload
    if (createVisibility === "private" && invitePayload) {
      invitePayload = null;
      hideInviteUI();
      if (openRoomBtn) openRoomBtn.textContent = "Create link";
    }
  });
}

// ---------------- Invite helpers (private create UI) ----------------
function hideInviteUI() {
  if (privateLinkSection) privateLinkSection.hidden = true;
  if (privateLinkInput) privateLinkInput.value = "";
}
function showInviteUI(link) {
  if (!privateLinkSection || !privateLinkInput) return;
  privateLinkInput.value = link;
  privateLinkSection.hidden = false;
}

// FEATURE: base64url encoding for invite payload in hash
function toBase64Url(str) {
  const b64 = btoa(unescape(encodeURIComponent(str)));
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function fromBase64Url(b64url) {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64url.length + 3) % 4);
  return decodeURIComponent(escape(atob(b64)));
}

// FEATURE: SHA-256 used to verify invite password locally
async function sha256Hex(input) {
  const enc = new TextEncoder();
  const buf = enc.encode(String(input));
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function buildInviteLink(payload) {
  const encoded = toBase64Url(JSON.stringify(payload));
  // Keep current page path (app.html/app) and querystring
  return `${location.origin}${location.pathname}${location.search}#invite=${encoded}`;
}

/**
 * FEATURE: Robust invite decoder (supports extra hash params too)
 * Accepts URLs like:
 *   /app.html#invite=eyJ...
 *   /app.html#invite=eyJ...&x=1
 */
function decodeInviteFromHash() {
  const rawHash = String(location.hash || "").replace(/^#/, "");
  if (!rawHash) return null;

  const params = new URLSearchParams(rawHash);
  const token = params.get("invite");
  if (!token) return null;

  try {
    const json = fromBase64Url(token);
    const obj = JSON.parse(json);
    if (!obj || obj.v !== 1) return null;
    if (!obj.rid || !obj.salt || !obj.pwHash || !Number.isFinite(obj.exp)) return null;
    return obj;
  } catch (e) {
    console.warn("[invite] failed to decode", e);
    return null;
  }
}

// Backward compatible name (your code calls this)
function readInviteFromUrl() {
  return decodeInviteFromHash();
}

// FEATURE: Clear only the hash, keep path + query
function clearInviteFromUrl() {
  try {
    history.replaceState(history.state, "", `${location.pathname}${location.search}`);
  } catch (_) {
    // fallback
    location.hash = "";
  }
}

// FEATURE: copy helper (clipboard -> textarea fallback)
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast("Copied");
    return true;
  } catch (_) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast("Copied");
      return true;
    } catch (_) {
      showToast("Copy failed");
      return false;
    }
  }
}

if (copyPrivateLinkBtn) {
  copyPrivateLinkBtn.addEventListener("click", async () => {
    const link = (privateLinkInput?.value || "").trim();
    if (!link) return;
    await copyText(link);
  });
}

if (regenerateLinkBtn) {
  regenerateLinkBtn.addEventListener("click", async () => {
    invitePayload = null;
    hideInviteUI();
    if (openRoomBtn) openRoomBtn.textContent = "Create link";
    showToast("Regenerated");
  });
}

// ---------------- Visibility UI (public vs private) ----------------
function updateVisibilityUI() {
  // Private-only: lock visibility
  createVisibility = "private";

  // Hide the segmented control if it exists
  try {
    const seg = visibilityButtons?.[0]?.closest?.(".create-segment");
    if (seg) seg.hidden = true;
  } catch (_) {}

  if (privatePasswordSection) privatePasswordSection.hidden = false;

  if (visibilityNote) visibilityNote.textContent = "Invite-only private rooms.";
  if (privatePasswordNote) privatePasswordNote.textContent = "Required for invite-only rooms.";

  if (openRoomBtn) openRoomBtn.textContent = invitePayload ? "Open room" : "Create link";

  // Public-only state is not used
}

// ---------------- Create button behavior ----------------
if (openRoomBtn) {
  openRoomBtn.addEventListener("click", async () => {
    // Private-only
    createVisibility = "private";

    // Require nickname
    {
      const raw = (nickInput?.value || myNick || "");
      const n = sanitizeNick(raw);
      if (!n) {
        showToast("Pick a nickname first");
        try { nickInput?.focus(); nickInput?.select?.(); } catch (_) {}
        return;
      }
      setNick(n);
      syncNickUI();
    }

    const nameInput = (roomNameInput?.value || "").trim();
    const network = torToggle?.checked ? "tor" : "standard";
    const ttlMs = Math.max(1, createExpiryMin) * 60 * 1000;
    const expiresAt = Date.now() + ttlMs;

    const pw = (privatePasswordInput?.value || "").trim();
    if (!pw) { showToast("Password required"); return; }

    // Create link (first click)
    if (!invitePayload) {
      const rid = "p_" + randomKey(10);
      const salt = "s_" + randomKey(10);
      const pwHash = await sha256Hex(`${salt}:${pw}`);

      invitePayload = {
        v: 1,
        rid,
        name: nameInput || createRoomNameAuto(),
        exp: expiresAt,
        net: network,
        salt,
        pwHash
      };

      const link = buildInviteLink(invitePayload);
      showInviteUI(link);

      // Ensure local private room exists (so "Open room" works next)
      let room = rooms.find(r => r.id === invitePayload.rid);
      if (!room) {
        room = addRoom({
          id: invitePayload.rid,
          visibility: "private",
          network: invitePayload.net || "standard",
          name: invitePayload.name || createRoomNameAuto(),
          ttlMs,
          expiresAt: invitePayload.exp,
          pwHash: invitePayload.pwHash,
          salt: invitePayload.salt
        });
      } else {
        room.visibility = "private";
        room.network = invitePayload.net || room.network || "standard";
        room.name = invitePayload.name || room.name;
        room.expiresAt = invitePayload.exp;
        room.pwHash = invitePayload.pwHash;
        room.salt = invitePayload.salt;
      }

      if (openRoomBtn) openRoomBtn.textContent = "Open room";
      showToast("Link created • Share it");

      // Create should NOT auto-enter (mobile-first flow). Always let the user
      // copy/share the invite link first, then tap "Open room" to enter.
      try {
        privateLinkInput?.focus();
        privateLinkInput?.select?.();
      } catch (_) {}
      return;
    }

    // Link already exists: open room again
    const existing = rooms.find(r => r.id === invitePayload.rid);
    if (existing) {
      enterRoom(existing.id);
    } else {
      const room = addRoom({
        id: invitePayload.rid,
        visibility: "private",
        network: invitePayload.net || "standard",
        name: invitePayload.name || createRoomNameAuto(),
        ttlMs,
        expiresAt: invitePayload.exp,
        pwHash: invitePayload.pwHash,
        salt: invitePayload.salt
      });
      enterRoom(room.id);
    }
  });
}
// ============================================================================
function showJoin(inv) {
  resetJoinPwCooldown();
  sidebarTabs.forEach(t => t.classList.remove("is-active"));
  hideAllSidebarViews();
  if (joinView) joinView.hidden = false;

  setSidebarHeader("Invite", ["Locked room", "Password required"]);

  if (joinRoomName) joinRoomName.textContent = inv.name || "Private room";
  if (joinRoomMeta) joinRoomMeta.textContent = `Expires: ${fmtEnding(inv.exp)} • Private`;


  // Nickname (required)
  if (joinNickInput) {
    joinNickInput.value = myNick ? String(myNick) : "";
  }

  if (joinPasswordInput) joinPasswordInput.value = "";
  if (joinHint) joinHint.textContent = "Required.";
  if (joinRoomBtn) joinRoomBtn.disabled = true;

  requestAnimationFrame(() => {
    if (!myNick) joinNickInput?.focus();
    else joinPasswordInput?.focus();
  });
}

function roomExists(id) {
  return rooms.some(r => r.id === id);
}

function syncJoinBtnEnabled() {
  if (joinCooldownRemainingMs() > 0) {
    if (joinRoomBtn) joinRoomBtn.disabled = true;
    return;
  }
  const pwOk = !!String(joinPasswordInput?.value || "").trim();
  const n = sanitizeNick(String(joinNickInput?.value || myNick || ""));
  const nickOk = !!n;
  if (joinRoomBtn) joinRoomBtn.disabled = !(pwOk && nickOk);
}

if (joinPasswordInput) {
  joinPasswordInput.addEventListener("input", syncJoinBtnEnabled);
}
if (joinNickInput) {
  joinNickInput.addEventListener("input", syncJoinBtnEnabled);
  joinNickInput.addEventListener("blur", () => {
    const n = sanitizeNick(joinNickInput.value);
    if (n) {
      joinNickInput.value = n;
    }
    syncJoinBtnEnabled();
  });
}

async function joinInvite(inv, password) {
  if (!inv) return false;

  // FEATURE: invite expiry
  if (inv.exp <= Date.now()) {
    showToast("Invite expired");
    clearInviteFromUrl();
    bootInvite = null;
    setActiveTab("create");
    return false;
  }

  // FEATURE: local password verification (no server storage for private rooms)
  const candidate = await sha256Hex(`${inv.salt}:${password}`);
  if (candidate !== inv.pwHash) {
    const delayMs = noteJoinBadPassword();
    const s = delayMs ? Math.ceil(delayMs / 1000) : 0;
    if (joinHint) joinHint.textContent = s ? `Wrong password. Try again in ${s}s.` : "Wrong password.";
    showToast(s ? `Wrong password. Try again in ${s}s.` : "Wrong password");
    return false;
  }

  // Private rooms are not in server directory, so ensure it exists locally
  if (!roomExists(inv.rid)) {
    addRoom({
      id: inv.rid,
      visibility: "private",
      network: inv.net || "standard",
      name: inv.name || "Private room",
      ttlMs: 1,
      expiresAt: inv.exp,
      pwHash: inv.pwHash,
      salt: inv.salt
    });
  }

  resetJoinPwCooldown();

  clearInviteFromUrl();
  bootInvite = null;

  enterRoom(inv.rid);
  return true;
}

if (joinRoomBtn) {
  joinRoomBtn.addEventListener("click", async () => {
    const pw = (joinPasswordInput?.value || "").trim();
    const inv = bootInvite || readInviteFromUrl(); // prefer stored boot invite
    if (!pw || !inv) return;

    const rem = joinCooldownRemainingMs();
    if (rem > 0) {
      const s = Math.ceil(rem / 1000);
      if (joinHint) joinHint.textContent = `Wait ${s}s before trying again.`;
      showToast(`Wait ${s}s before trying again.`);
      if (joinRoomBtn) joinRoomBtn.disabled = true;
      startJoinCooldownTimer();
      return;
    }

    // Nickname required
    const n = sanitizeNick(String(joinNickInput?.value || myNick || ""));
    if (!n) {
      showToast("Pick a nickname");
      try { joinNickInput?.focus(); joinNickInput?.select?.(); } catch (_) {}
      return;
    }
    setNick(n);
    syncNickUI();
    if (joinNickInput) joinNickInput.value = n;

    joinRoomBtn.disabled = true;
    await joinInvite(inv, pw);
    if (joinView && !joinView.hidden) syncJoinBtnEnabled();
  });
}

if (joinCancelBtn) {
  joinCancelBtn.addEventListener("click", () => {
    clearInviteFromUrl();
    bootInvite = null;
    setActiveTab("create");
  });
}


// ============================================================================
// COMPOSER (room chat input)
// ============================================================================
// DRAWER RESIZE (desktop only; pointer capture)
// ============================================================================
function setupDrawerResize() {
  if (!chatDrawer || !drawerHandle) return;

  let dragging = false;
  let startY = 0;
  let startH = 0;

  function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

  function onMove(e) {
    if (!dragging) return;
    const delta = startY - e.clientY;
    const max = Math.max(240, window.innerHeight);
    const newH = clamp(startH + delta, 240, max);
    chatDrawer.style.setProperty("--drawer-h", `${newH}px`);
    if (e.cancelable) e.preventDefault();
  }

  function onUp() {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove("is-dragging");
    window.removeEventListener("pointermove", onMove, true);
    window.removeEventListener("pointerup", onUp, true);
    window.removeEventListener("pointercancel", onUp, true);
  }

  drawerHandle.addEventListener("pointerdown", (e) => {
    if (isMobileLayout() || !activeRoomId) return;

    dragging = true;
    document.body.classList.add("is-dragging");

    startY = e.clientY;
    startH = chatDrawer.getBoundingClientRect().height;

    try { drawerHandle.setPointerCapture(e.pointerId); } catch (_) { }

    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);

    if (e.cancelable) e.preventDefault();
    e.stopPropagation();
  }, { capture: true });
}


// ============================================================================
// QUICK REACTIONS (ephemeral, DOM-only)
// ============================================================================
// Icons-only (no emoji). Purely client-side and fades out.
const QUICK_REACTIONS = [
  { key: "ghost", icon: "/icons/outline/moon.svg", label: "Ghost" },
  { key: "heart", icon: "/icons/outline/heart.svg", label: "Heart" },
  { key: "spark", icon: "/icons/outline/sparkles.svg", label: "Spark" },
  { key: "quiet", icon: "/icons/outline/speaker-x-mark.svg", label: "Quiet" },
  { key: "more", icon: "/icons/outline/ellipsis-horizontal.svg", label: "More" },
  { key: "fire", icon: "/icons/outline/fire.svg", label: "Fire" }
];

let openReactPopoverFor = null;
let quickReactDocListenerInstalled = false;

function getReactionDef(key) {
  const k = String(key || "");
  return QUICK_REACTIONS.find(r => r.key === k) || null;
}

function closeReactionPopover() {
  if (!openReactPopoverFor) return;
  const pop = openReactPopoverFor.querySelector(".react-popover");
  if (pop) pop.remove();
  openReactPopoverFor = null;
}

function addReactionToMessage(msgEl, key) {
  if (!msgEl) return;
  const def = getReactionDef(key);
  if (!def) return;

  const wrap = msgEl.querySelector(".msg-reactions");
  if (!wrap) return;

  const existing = [...wrap.querySelectorAll(".react-pill")].find(p => p.dataset.key === def.key);
  if (existing) {
    const countEl = existing.querySelector(".count");
    const prev = Number(existing.dataset.count || "1");
    const next = prev + 1;
    existing.dataset.count = String(next);
    if (countEl) countEl.textContent = String(next);

    existing.classList.remove("is-pop");
    void existing.offsetWidth;
    existing.classList.add("is-pop");
    setTimeout(() => existing.classList.remove("is-pop"), 180);
    return;
  }

  const pill = document.createElement("span");
  pill.className = "react-pill is-pop";
  pill.dataset.key = def.key;
  pill.dataset.count = "1";
  pill.title = def.label;

  const img = document.createElement("img");
  img.className = "react-icon";
  img.src = def.icon;
  img.alt = "";
  img.decoding = "async";

  const c = document.createElement("span");
  c.className = "count";
  c.textContent = "1";

  pill.appendChild(img);
  pill.appendChild(c);
  wrap.appendChild(pill);

  setTimeout(() => pill.classList.remove("is-pop"), 180);

  // fade out + remove (ephemeral)
  setTimeout(() => pill.classList.add("is-fade"), 2400);
  setTimeout(() => { try { pill.remove(); } catch (_) {} }, 4200);
}

function openReactionPopover(msgEl) {
  if (!msgEl) return;

  if (openReactPopoverFor === msgEl) {
    closeReactionPopover();
    return;
  }
  closeReactionPopover();
  openReactPopoverFor = msgEl;

  const pop = document.createElement("div");
  pop.className = "react-popover";
  pop.setAttribute("role", "menu");
  pop.setAttribute("aria-label", "Quick reactions");

  QUICK_REACTIONS.forEach(r => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "react-emoji-btn";
    b.setAttribute("data-react-key", r.key);
    b.setAttribute("aria-label", `React: ${r.label}`);

    const img = document.createElement("img");
    img.className = "react-icon";
    img.src = r.icon;
    img.alt = "";
    img.decoding = "async";

    b.appendChild(img);
    pop.appendChild(b);
  });

  msgEl.appendChild(pop);
}

function setupQuickReactions() {
  if (!messageListEl) return;
  if (messageListEl.dataset.quickReactions === "1") return;
  messageListEl.dataset.quickReactions = "1";

  // Global outside-click closer (installed once)
  if (!quickReactDocListenerInstalled) {
    quickReactDocListenerInstalled = true;
    document.addEventListener("pointerdown", (e) => {
      if (!openReactPopoverFor) return;
      const inside = openReactPopoverFor.contains(e.target);
      if (!inside) closeReactionPopover();
    });
  }

  messageListEl.addEventListener("click", (e) => {
    const reactBtn = e.target.closest(".react-emoji-btn");
    if (reactBtn) {
      const msgEl = reactBtn.closest(".message");
      const key = reactBtn.getAttribute("data-react-key");
      if (msgEl && key) addReactionToMessage(msgEl, key);
      closeReactionPopover();
      return;
    }

    const openBtn = e.target.closest(".message-react-open");
    if (openBtn) {
      const msgEl = openBtn.closest(".message");
      openReactionPopover(msgEl);
      return;
    }
  });

  // Double-click quick reaction (ghost)
  messageListEl.addEventListener("dblclick", (e) => {
    const msgEl = e.target.closest(".message");
    if (!msgEl) return;
    addReactionToMessage(msgEl, "ghost");
  });
}

// ============================================================================
// EXPLORE SEARCH HANDLERS (input + esc + clear + Cmd/Ctrl+K)
// ============================================================================
if (roomSearch) {
  roomSearch.addEventListener("input", () => {
    exploreQuery = roomSearch.value || "";
    clearTimeout(exploreSearchTimer);
    exploreSearchTimer = setTimeout(() => {
      renderExplore();
    }, 60);
  });

  roomSearch.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      exploreQuery = "";
      roomSearch.value = "";
      renderExplore();
      roomSearch.blur();
    }
  });
}

if (roomSearchClear) {
  roomSearchClear.addEventListener("click", () => {
    exploreQuery = "";
    if (roomSearch) {
      roomSearch.value = "";
      roomSearch.focus();
    }
    renderExplore();
  });
}

document.addEventListener("keydown", (e) => {
  const isK = e.key.toLowerCase() === "k";
  if (!isK || !(e.ctrlKey || e.metaKey)) return;

  const exploreVisible = exploreView && !exploreView.hidden;
  if (!exploreVisible) return;

  e.preventDefault();
  roomSearch?.focus();
  roomSearch?.select();
});

// Mark UI as successfully bound (boot health uses this to avoid false alarms)
window.__GHOSTY_UI_READY__ = true;

