// public/js/app.crypto.js
// GhostyMsg — Phase 5.3 E2EE (sender keys, scalable)
//   Handshake: ECDH P-256 (baseline) + optional X25519 (feature-detect)
//   KDF:       HKDF-SHA256
//   AEAD:      AES-256-GCM
// Keys are memory-only (no localStorage/sessionStorage/IndexedDB).
// Encrypts message CONTENT only; server still sees metadata (roomId/from/nick).
//
// Phase 5.1 rules preserved:
//   - Strict E2EE-only (no plaintext fallback)
//   - Rekey on join/leave
//
// Phase 5.3:
//   - Sender-key chat: each sender shares a symmetric key to peers once per rekey.
//   - Each chat message is encrypted once (not per-recipient), preventing JSON size explosion.

(() => {
  const VERSION = 1;
  const te = new TextEncoder();
  const td = new TextDecoder();

  function hasWebCrypto() {
    return !!(
      globalThis.crypto &&
      crypto.subtle &&
      typeof crypto.subtle.generateKey === "function" &&
      typeof crypto.getRandomValues === "function"
    );
  }

  function utf8(str) {
    return te.encode(String(str ?? ""));
  }

  function bytesToB64(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function b64ToBytes(b64) {
    const bin = atob(String(b64 || ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function b64UrlFromBytes(bytes) {
    return bytesToB64(bytes)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  }

  function randKeyId() {
    const b = new Uint8Array(12);
    crypto.getRandomValues(b);
    return b64UrlFromBytes(b);
  }

  async function sha256(u8) {
    const buf = await crypto.subtle.digest("SHA-256", u8);
    return new Uint8Array(buf);
  }

  function hex(bytes, take = 6) {
    const n = Math.min(take, bytes.length);
    let s = "";
    for (let i = 0; i < n; i++) s += bytes[i].toString(16).padStart(2, "0");
    return s;
  }

  function isObj(x) {
    return !!x && typeof x === "object" && !Array.isArray(x);
  }

  function isSafeStr(s, max = 128) {
    return typeof s === "string" && s.length > 0 && s.length <= max;
  }

  function isPubJwkP256(jwk) {
    if (!isObj(jwk)) return false;
    if (jwk.kty !== "EC") return false;
    if (jwk.crv !== "P-256") return false;
    if (!isSafeStr(jwk.x, 128) || !isSafeStr(jwk.y, 128)) return false;
    return true;
  }

  function isPubJwkX25519(jwk) {
    if (!isObj(jwk)) return false;
    if (jwk.kty !== "OKP") return false;
    if (jwk.crv !== "X25519") return false;
    if (!isSafeStr(jwk.x, 128)) return false;
    return true;
  }

  function isPubJwkForAlg(alg, jwk) {
    const a = String(alg || "");
    if (a === "X25519") return isPubJwkX25519(jwk);
    return isPubJwkP256(jwk);
  }

  const state = {
    roomId: null,
    salt: null,

    myKeys: null, // alg -> {kp,pub,keyId,alg}
    supportsX25519: false,

    // Legacy aliases (P-256)
    myKeyPair: null,
    myKeyId: null,
    myPubJwk: null,

    peers: new Map(), // peerId -> {alg, peerKeyId, peerPubJwk, sendKey, recvKey, fp, ...}
    sentHelloTo: new Set(),
    enabled: true,

    // strict + rekey
    strict: true,
    lastPeerSig: "",
    lastRekeySig: "",
    lastRekeyAt: 0,
    rekeyInFlight: false,
    rekeyTimer: null,

    // Phase 5.3 sender keys
    mySender: null, // { skId, bytes, key }
    myOldSenders: [], // [{skId, bytes, key}]
    sentSenderTo: new Map(), // peerId -> skId (current)
    peerSenderKeys: new Map(), // peerId -> Map(skId -> CryptoKey)
    requestedSender: new Set(), // `${peerId}|${skIdOrCurrent}`
  };

  function resetState() {
    state.roomId = null;
    state.salt = null;
    state.myKeys = null;
    state.supportsX25519 = false;
    state.myKeyPair = null;
    state.myKeyId = null;
    state.myPubJwk = null;
    state.peers = new Map();
    state.sentHelloTo = new Set();

    state.strict = true;
    state.lastPeerSig = "";
    state.lastRekeySig = "";
    state.lastRekeyAt = 0;
    state.rekeyInFlight = false;
    try { if (state.rekeyTimer) clearTimeout(state.rekeyTimer); } catch {}
    state.rekeyTimer = null;

    state.mySender = null;
    state.myOldSenders = [];
    state.sentSenderTo = new Map();
    state.peerSenderKeys = new Map();
    state.requestedSender = new Set();
  }

  function expectedPeerIds() {
    try {
      const all = Array.from(roomPeerIds || []);
      const self = String(myGhostId || "");
      return all
        .map((id) => String(id || "").trim())
        .filter((id) => id && id !== "system" && id !== "undefined" && id !== "null" && id !== self);
    } catch {
      return [];
    }
  }

  function peerCount() {
    return expectedPeerIds().length;
  }

  function secureCount() {
    let n = 0;
    for (const pid of expectedPeerIds()) {
      const p = state.peers.get(String(pid));
      if (p && p.sendKey && p.recvKey) n++;
    }
    return n;
  }

  function senderKeyCount() {
    let n = 0;
    for (const pid of expectedPeerIds()) {
      const m = state.peerSenderKeys.get(String(pid));
      if (m && m.size > 0) n++;
    }
    return n;
  }

  function sentMySenderCount() {
    const skId = state.mySender?.skId;
    if (!skId) return 0;
    let n = 0;
    for (const pid of expectedPeerIds()) {
      if (state.sentSenderTo.get(String(pid)) === skId) n++;
    }
    return n;
  }

  function statusSummary() {
    if (!hasWebCrypto()) {
      return {
        supported: false,
        active: false,
        secure: false,
        peers: 0,
        securePeers: 0,
        senderSecurePeers: 0,
        preferredAlg: "P-256",
        x25519: false,
      };
    }

    const peers = peerCount();
    const secured = secureCount();
    const senderSecured = senderKeyCount();

    return {
      supported: true,
      active: !!state.roomId,
      secure: peers === 0 ? true : (secured === peers && senderSecured === peers),
      peers,
      securePeers: secured,
      senderSecurePeers: senderSecured,
      preferredAlg: state.supportsX25519 ? "X25519" : "P-256",
      x25519: !!state.supportsX25519,
    };
  }

  async function roomSalt(roomId) {
    return sha256(utf8(`ghostymsg|e2ee|v${VERSION}|room|${roomId}`));
  }

  async function hkdfAesKey(sharedBits, saltBytes, infoStr) {
    const baseKey = await crypto.subtle.importKey(
      "raw",
      sharedBits,
      "HKDF",
      false,
      ["deriveKey"]
    );
    const key = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: saltBytes, info: utf8(infoStr) },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
    return key;
  }

  function orderedPair(a, b) {
    const x = String(a);
    const y = String(b);
    return x < y ? [x, y] : [y, x];
  }

  async function computeFingerprint(roomId, alg, aId, bId, aKid, bKid, aPub, bPub) {
    const material = utf8(JSON.stringify({ roomId, v: VERSION, alg, aId, bId, aKid, bKid, aPub, bPub }));
    const h = await sha256(material);
    return hex(h, 6); // 12 hex chars
  }

  async function generateMyKeys() {
    const keys = {};

    // P-256
    const kpP = await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"]
    );
    const pubP = await crypto.subtle.exportKey("jwk", kpP.publicKey);
    keys["P-256"] = { kp: kpP, pub: pubP, keyId: randKeyId(), alg: "P-256" };

    // X25519 (feature-detect)
    let x25519 = false;
    try {
      const kpX = await crypto.subtle.generateKey(
        { name: "X25519" },
        true,
        ["deriveBits"]
      );
      const pubX = await crypto.subtle.exportKey("jwk", kpX.publicKey);
      if (isPubJwkX25519(pubX)) {
        keys["X25519"] = { kp: kpX, pub: pubX, keyId: randKeyId(), alg: "X25519" };
        x25519 = true;
      }
    } catch {
      // not supported
    }

    return { keys, x25519 };
  }

  async function newSenderKey() {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const key = await crypto.subtle.importKey(
      "raw",
      bytes,
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"]
    );
    return { skId: randKeyId(), bytes, key };
  }

  function rotateSenderKey(reason = "rotate") {
    // called after crypto key rotation OR room start
    const prev = state.mySender;
    if (prev && prev.skId) {
      state.myOldSenders.unshift(prev);
      state.myOldSenders = state.myOldSenders.slice(0, 2);
    }
    state.mySender = null;
    state.sentSenderTo = new Map();
    state.peerSenderKeys = new Map();
    state.requestedSender = new Set();
    // mySender is created asynchronously by caller
    try { if (typeof DEBUG !== "undefined" && DEBUG) console.log("[E2EE] sender-key rotate:", reason); } catch {}
  }

  function canSendWS() {
    return typeof wsSend === "function";
  }

  function buildHelloPayload(to) {
    if (!state.roomId || !state.myKeys) return null;
    const p = state.myKeys["P-256"];
    if (!p?.pub || !p?.keyId) return null;

    const keys = [];
    if (state.myKeys["X25519"]?.pub && state.myKeys["X25519"]?.keyId) {
      keys.push({ alg: "X25519", keyId: state.myKeys["X25519"].keyId, pub: state.myKeys["X25519"].pub });
    }
    keys.push({ alg: "P-256", keyId: p.keyId, pub: p.pub });

    return {
      t: to ? "cryptoHelloTo" : "cryptoHello",
      v: VERSION,
      ts: Date.now(),
      keyId: p.keyId,
      pub: p.pub,
      keys,
      ...(to ? { to: String(to) } : {}),
    };
  }

  function sendHelloBroadcast() {
    if (!canSendWS()) return;
    const payload = buildHelloPayload(null);
    if (!payload) return;
    wsSend(payload);
  }

  function sendHelloTo(toGhostId) {
    const to = String(toGhostId || "");
    if (!to || !canSendWS()) return;
    const payload = buildHelloPayload(to);
    if (!payload) return;
    state.sentHelloTo.add(to);
    wsSend(payload);
  }

  function helloTo(toGhostId) {
    sendHelloTo(toGhostId);
  }

  async function derivePeerKeys(peerId, alg, peerKeyId, peerPubJwk) {
    if (!state.myKeys || !state.salt || !state.roomId) return null;

    const pid = String(peerId || "");
    const a = String(alg || "");
    if (!pid) return null;
    if (!isSafeStr(peerKeyId, 64)) return null;
    if (!isPubJwkForAlg(a, peerPubJwk)) return null;

    const mine = state.myKeys[a];
    if (!mine?.kp?.privateKey || !mine?.keyId || !mine?.pub) return null;

    let peerPubKey;
    let sharedBits;

    if (a === "X25519") {
      peerPubKey = await crypto.subtle.importKey(
        "jwk",
        peerPubJwk,
        { name: "X25519" },
        true,
        []
      );
      sharedBits = await crypto.subtle.deriveBits(
        { name: "X25519", public: peerPubKey },
        mine.kp.privateKey,
        256
      );
    } else {
      peerPubKey = await crypto.subtle.importKey(
        "jwk",
        peerPubJwk,
        { name: "ECDH", namedCurve: "P-256" },
        true,
        []
      );
      sharedBits = await crypto.subtle.deriveBits(
        { name: "ECDH", public: peerPubKey },
        mine.kp.privateKey,
        256
      );
    }

    const [aId, bId] = orderedPair(myGhostId, pid);
    const myKid = String(mine.keyId);
    const aKid = (aId === String(myGhostId)) ? myKid : String(peerKeyId);
    const bKid = (bId === String(pid)) ? String(peerKeyId) : myKid;

    const infoAtoB = `ghostymsg|e2ee|v${VERSION}|alg:${a}|room:${state.roomId}|${aId}->${bId}|kidA:${aKid}|kidB:${bKid}`;
    const infoBtoA = `ghostymsg|e2ee|v${VERSION}|alg:${a}|room:${state.roomId}|${bId}->${aId}|kidA:${aKid}|kidB:${bKid}`;

    const keyAtoB = await hkdfAesKey(sharedBits, state.salt, infoAtoB);
    const keyBtoA = await hkdfAesKey(sharedBits, state.salt, infoBtoA);

    const sendKey = (String(myGhostId) === aId) ? keyAtoB : keyBtoA;
    const recvKey = (String(myGhostId) === aId) ? keyBtoA : keyAtoB;

    const myPub = mine.pub;
    const fp = await computeFingerprint(
      state.roomId, a,
      aId, bId,
      aKid, bKid,
      (aId === String(myGhostId)) ? myPub : peerPubJwk,
      (bId === String(pid)) ? peerPubJwk : myPub
    );

    return { sendKey, recvKey, fp };
  }

  async function encryptFor(peerId, plaintext) {
    const pid = String(peerId || "");
    const peer = state.peers.get(pid);
    if (!peer?.sendKey) return null;

    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const pt = utf8(plaintext);
    const ctBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, peer.sendKey, pt);
    const ct = new Uint8Array(ctBuf);
    return { n: bytesToB64(iv), c: bytesToB64(ct) };
  }

  async function decryptFrom(peerId, box) {
    const pid = String(peerId || "");
    const peer = state.peers.get(pid);
    if (!peer?.recvKey) return null;
    if (!isObj(box) || !isSafeStr(box.n, 128) || !isSafeStr(box.c, 8192)) return null;

    try {
      const iv = b64ToBytes(box.n);
      const ct = b64ToBytes(box.c);
      if (iv.length !== 12) return null;
      const ptBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, peer.recvKey, ct);
      const text = td.decode(new Uint8Array(ptBuf));
      return String(text || "");
    } catch {
      return null;
    }
  }

  async function sendE2EEBox(toPeerId, payloadObj) {
    const to = String(toPeerId || "");
    if (!to || !state.roomId || !canSendWS()) return false;

    const box = await encryptFor(to, JSON.stringify(payloadObj || {}));
    if (!box) return false;

    // Size pre-check (client cap mirrors server cap)
    const msg = { t: "e2eeBox", v: VERSION, to, n: box.n, c: box.c };
    try {
      const json = JSON.stringify(msg);
      if (json.length > (CLIENT_LIMITS?.maxWsJsonBytes || 8192)) return false;
    } catch {
      return false;
    }

    wsSend(msg);
    return true;
  }

  async function shareMySenderKeyTo(peerId) {
    const pid = String(peerId || "");
    if (!pid || pid === String(myGhostId)) return false;
    if (!state.mySender?.skId || !state.mySender?.bytes) return false;

    const already = state.sentSenderTo.get(pid);
    if (already === state.mySender.skId) return true;

    const payload = {
      type: "senderKey",
      skId: state.mySender.skId,
      key: bytesToB64(state.mySender.bytes),
    };
    const ok = await sendE2EEBox(pid, payload);
    if (ok) state.sentSenderTo.set(pid, state.mySender.skId);
    return ok;
  }

  async function requestSenderKey(peerId, wantSkIdOrCurrent = "current") {
    const pid = String(peerId || "");
    if (!pid || pid === String(myGhostId)) return;

    const token = `${pid}|${String(wantSkIdOrCurrent || "current")}`;
    if (state.requestedSender.has(token)) return;
    state.requestedSender.add(token);

    const payload = {
      type: "senderKeyReq",
      want: String(wantSkIdOrCurrent || "current"),
    };
    await sendE2EEBox(pid, payload);
  }

  function peersSignature(ids) {
    const arr = (Array.isArray(ids) ? ids : []).map(String).filter(Boolean).sort();
    return arr.join("|");
  }

  function currentExpectedPeers() {
    return expectedPeerIds().map(String).filter(Boolean);
  }

  async function rekey(reason = "rekey") {
    if (!hasWebCrypto() || !state.enabled) return { ok: false, err: "unsupported" };
    if (!state.roomId || String(state.roomId) !== String(activeRoomId || "")) return { ok: false, err: "not_active" };

    const now = Date.now();
    if (now - (state.lastRekeyAt || 0) < 800) return { ok: false, err: "cooldown" };
    if (state.rekeyInFlight) return { ok: false, err: "busy" };

    state.rekeyInFlight = true;
    state.lastRekeyAt = now;

    try {
      // rotate ECDH keys
      const my = await generateMyKeys();
      state.myKeys = my.keys;
      state.supportsX25519 = !!my.x25519;

      // legacy aliases (P-256)
      const p = state.myKeys?.["P-256"];
      state.myKeyPair = p?.kp || null;
      state.myKeyId = p?.keyId || null;
      state.myPubJwk = p?.pub || null;

      // rotate sender key
      rotateSenderKey(reason);
      state.mySender = await newSenderKey();

      // drop peer sessions
      state.peers = new Map();
      state.sentHelloTo = new Set();

      // announce
      sendHelloBroadcast();
      for (const pid of currentExpectedPeers()) {
        if (pid && pid !== String(myGhostId)) sendHelloTo(pid);
      }

      state.lastRekeySig = peersSignature(currentExpectedPeers());

      try { if (typeof DEBUG !== "undefined" && DEBUG) console.log("[E2EE] rekey:", reason); } catch {}
      return { ok: true };
    } finally {
      state.rekeyInFlight = false;
    }
  }

  async function updatePeers() {
    if (!state.roomId || String(state.roomId) !== String(activeRoomId || "")) return;

    const sig = peersSignature(currentExpectedPeers());
    if (!state.lastPeerSig) state.lastPeerSig = sig;

    if (sig !== state.lastPeerSig) {
      state.lastPeerSig = sig;
    }

    // Only rekey if membership signature differs from the one we last rekeyed for.
    if (sig && sig !== state.lastRekeySig) {
      try {
        const r = await rekey("membership_change");
        if (!r?.ok && (r?.err === "cooldown" || r?.err === "busy")) {
          if (!state.rekeyTimer) {
            state.rekeyTimer = setTimeout(() => {
              state.rekeyTimer = null;
              try { updatePeers(); } catch {}
            }, 950);
          }
        }
      } catch {
        // ignore
      }
    }
  }

  async function start(roomId, initialPeers = []) {
    if (!hasWebCrypto()) {
      state.enabled = false;
      try { if (typeof showToast === "function") showToast("E2EE unavailable in this browser"); } catch {}
      return;
    }

    state.enabled = true;
    state.strict = true;
    state.lastPeerSig = "";
    state.lastRekeySig = "";
    state.lastRekeyAt = 0;
    state.rekeyInFlight = false;
    state.rekeyTimer = null;

    const rid = String(roomId || "");
    if (!rid) return;

    resetState();
    state.roomId = rid;

    // seed membership signature so first updatePeers() doesn't miss
    state.lastPeerSig = peersSignature(Array.isArray(initialPeers) ? initialPeers : []);
    state.lastRekeySig = state.lastPeerSig;

    state.salt = await roomSalt(rid);

    // new ECDH keys
    const my = await generateMyKeys();
    state.myKeys = my.keys;
    state.supportsX25519 = !!my.x25519;

    // legacy aliases (P-256)
    const p = state.myKeys?.["P-256"];
    state.myKeyPair = p?.kp || null;
    state.myKeyId = p?.keyId || null;
    state.myPubJwk = p?.pub || null;

    // new sender key
    rotateSenderKey("start");
    state.mySender = await newSenderKey();

    // announce
    sendHelloBroadcast();
    (Array.isArray(initialPeers) ? initialPeers : []).forEach((pid) => {
      const to = String(pid || "");
      if (to && to !== String(myGhostId)) sendHelloTo(to);
    });
  }

  function stop() {
    resetState();
  }

  async function afterPeerSecure(peerId) {
    const pid = String(peerId || "");
    if (!pid) return;

    // Push our sender key
    try { await shareMySenderKeyTo(pid); } catch {}

    // If we don't have theirs yet, request current
    const have = state.peerSenderKeys.get(pid);
    if (!have || have.size === 0) {
      try { await requestSenderKey(pid, "current"); } catch {}
    }
  }

  async function handleHello(msg) {
    if (!hasWebCrypto()) return;
    if (!state.roomId || String(state.roomId) !== String(activeRoomId || "")) return;

    const from = String(msg?.from || "");
    if (!from || from === String(myGhostId)) return;
    if (Number(msg?.v) !== VERSION) return;

    const keysMap = new Map();

    if (Array.isArray(msg?.keys)) {
      for (const k of msg.keys) {
        if (!isObj(k)) continue;
        const alg = String(k.alg || "");
        const kid = String(k.keyId || "");
        const pub = k.pub;
        if (!alg || !kid) continue;
        if (!isSafeStr(kid, 64)) continue;
        if (alg !== "P-256" && alg !== "X25519") continue;
        if (!isPubJwkForAlg(alg, pub)) continue;
        if (!keysMap.has(alg)) keysMap.set(alg, { alg, keyId: kid, pub });
      }
    }

    // Legacy fields (P-256)
    if (isSafeStr(msg?.keyId, 64) && isPubJwkP256(msg?.pub)) {
      if (!keysMap.has("P-256")) keysMap.set("P-256", { alg: "P-256", keyId: String(msg.keyId), pub: msg.pub });
    }

    if (keysMap.size === 0) return;

    // Choose best common alg
    let chosenAlg = null;
    if (state.myKeys?.["X25519"] && keysMap.has("X25519")) chosenAlg = "X25519";
    else if (state.myKeys?.["P-256"] && keysMap.has("P-256")) chosenAlg = "P-256";
    else return;

    const chosen = keysMap.get(chosenAlg);
    if (!chosen) return;

    const ts = (typeof msg.ts === "number" && Number.isFinite(msg.ts)) ? Number(msg.ts) : Date.now();

    const existing = state.peers.get(from);
    const existingTs = existing && typeof existing.peerHelloTs === "number" ? existing.peerHelloTs : 0;

    // Prevent rollback after rekey
    if (existing && existingTs && ts < existingTs) return;

    const sameKey = existing && existing.peerKeyId === chosen.keyId && existing.alg === chosenAlg;

    if (!sameKey) {
      try {
        const keys = await derivePeerKeys(from, chosenAlg, chosen.keyId, chosen.pub);
        if (!keys) return;
        state.peers.set(from, {
          peerKeys: Object.fromEntries(Array.from(keysMap.entries()).map(([a, v]) => [a, { keyId: v.keyId, pub: v.pub }])),
          alg: chosenAlg,
          peerKeyId: chosen.keyId,
          peerPubJwk: chosen.pub,
          peerHelloTs: ts,
          sendKey: keys.sendKey,
          recvKey: keys.recvKey,
          fp: keys.fp,
          readyAt: Date.now(),
        });
      } catch {
        return;
      }
    } else {
      try { existing.peerHelloTs = Math.max(existingTs, ts); } catch {}
    }

    // Ensure reciprocity
    if (!state.sentHelloTo.has(from)) {
      sendHelloTo(from);
    }

    // After secure session, exchange sender keys
    try { await afterPeerSecure(from); } catch {}
  }

  async function handleBox(msg) {
    // msg: {t:"e2eeBox", from, n, c}
    const from = String(msg?.from || "");
    if (!from || from === String(myGhostId)) return;
    if (!state.roomId || String(msg?.roomId || "") !== String(state.roomId)) return;

    // If we somehow received content before keys, ask for a hello.
    if (!state.peers.get(from)?.recvKey) {
      if (!state.sentHelloTo.has(from)) sendHelloTo(from);
      return;
    }

    const clear = await decryptFrom(from, { n: msg?.n, c: msg?.c });
    if (!clear) return;

    let payload = null;
    try { payload = JSON.parse(clear); } catch { return; }
    if (!isObj(payload) || !isSafeStr(payload.type, 32)) return;

    if (payload.type === "senderKey") {
      const skId = String(payload.skId || "");
      const keyB64 = String(payload.key || "");
      if (!isSafeStr(skId, 64) || !isSafeStr(keyB64, 256)) return;
      let bytes;
      try { bytes = b64ToBytes(keyB64); } catch { return; }
      if (!(bytes instanceof Uint8Array) || bytes.length !== 32) return;

      try {
        const k = await crypto.subtle.importKey(
          "raw",
          bytes,
          { name: "AES-GCM" },
          false,
          ["encrypt", "decrypt"]
        );

        let map = state.peerSenderKeys.get(from);
        if (!map) {
          map = new Map();
          state.peerSenderKeys.set(from, map);
        }
        map.set(skId, k);

        // bound memory per peer
        if (map.size > 3) {
          const keys = Array.from(map.keys());
          for (let i = 0; i < keys.length - 3; i++) map.delete(keys[i]);
        }
      } catch {
        return;
      }

      return;
    }

    if (payload.type === "senderKeyReq") {
      const want = String(payload.want || "current");

      // find requested sender key (current or old)
      let chosen = null;
      if (want === "current") {
        chosen = state.mySender;
      } else {
        const w = String(want);
        if (state.mySender?.skId === w) chosen = state.mySender;
        if (!chosen) {
          for (const old of state.myOldSenders) {
            if (old?.skId === w) { chosen = old; break; }
          }
        }
      }

      if (chosen?.skId && chosen?.bytes) {
        try {
          await sendE2EEBox(from, {
            type: "senderKey",
            skId: chosen.skId,
            key: bytesToB64(chosen.bytes),
          });
        } catch {}
      }
      return;
    }
  }

  async function encryptWithSender(text) {
    if (!state.mySender?.key || !state.mySender?.skId) return null;

    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);

    const pt = utf8(text);
    const ctBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, state.mySender.key, pt);
    const ct = new Uint8Array(ctBuf);

    return { skId: state.mySender.skId, n: bytesToB64(iv), c: bytesToB64(ct) };
  }

  async function decryptWithPeerSender(from, skId, n, c) {
    const pid = String(from || "");
    if (!pid) return null;

    const map = state.peerSenderKeys.get(pid);
    const key = map?.get(String(skId || ""));
    if (!key) return null;

    try {
      const iv = b64ToBytes(n);
      const ct = b64ToBytes(c);
      if (iv.length !== 12) return null;
      const ptBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
      return String(td.decode(new Uint8Array(ptBuf)) || "");
    } catch {
      return null;
    }
  }

  async function sendChat(text) {
    if (!state.enabled || !hasWebCrypto()) return { ok: false, err: "unsupported" };
    if (!state.roomId || String(state.roomId) !== String(activeRoomId || "")) return { ok: false, err: "not_active" };
    if (!isSafeStr(text, (CLIENT_LIMITS?.maxRoomText || 280) + 20)) return { ok: false, err: "bad_text" };

    const peers = expectedPeerIds();

    // strict: do not send if alone
    if (peers.length === 0) return { ok: false, err: "alone" };

    // strict: require full readiness with everyone (pairwise + sender-key exchange)
    const secured = secureCount();
    const senderSecured = senderKeyCount();
    const sentMine = sentMySenderCount();

    if (secured !== peers.length || senderSecured !== peers.length || sentMine !== peers.length) {
      // Try to accelerate by sending our sender key + requesting theirs
      for (const pid of peers) {
        if (state.peers.get(pid)?.sendKey) {
          try { await shareMySenderKeyTo(pid); } catch {}
          const have = state.peerSenderKeys.get(pid);
          if (!have || have.size === 0) {
            try { await requestSenderKey(pid, "current"); } catch {}
          }
        } else {
          if (!state.sentHelloTo.has(pid)) sendHelloTo(pid);
        }
      }
      return { ok: false, err: "not_ready" };
    }

    const box = await encryptWithSender(text);
    if (!box) return { ok: false, err: "not_ready" };

    const payload = { t: "say_sk", v: VERSION, skId: box.skId, n: box.n, c: box.c };

    try {
      const json = JSON.stringify(payload);
      if (json.length > (CLIENT_LIMITS?.maxWsJsonBytes || 8192)) {
        return { ok: false, err: "too_large" };
      }
    } catch {
      return { ok: false, err: "encode" };
    }

    if (!canSendWS()) return { ok: false, err: "ws" };
    wsSend(payload);
    return { ok: true, delivered: peers.length };
  }

  async function receiveMsg(msg) {
    // Supports both Phase 5.3 msg_sk and earlier msg_e2ee.

    const from = String(msg?.from || "");
    if (!from || from === String(myGhostId)) return null;
    if (!state.roomId || String(msg?.roomId || "") !== String(state.roomId)) return null;

    // Phase 5.3
    if (msg.t === "msg_sk") {
      const skId = String(msg?.skId || "");
      const n = String(msg?.n || "");
      const c = String(msg?.c || "");
      if (!isSafeStr(skId, 64) || !isSafeStr(n, 128) || !isSafeStr(c, 8192)) return null;

      // If missing sender key, request it.
      const map = state.peerSenderKeys.get(from);
      if (!map || !map.has(skId)) {
        // Ensure pairwise session exists
        if (!state.peers.get(from)?.recvKey) {
          if (!state.sentHelloTo.has(from)) sendHelloTo(from);
        } else {
          await requestSenderKey(from, skId);
        }
        return null;
      }

      return decryptWithPeerSender(from, skId, n, c);
    }

    // Phase 5.0/5.1
    if (msg.t === "msg_e2ee") {
      if (!isObj(msg?.boxes)) return null;
      const myBox = msg.boxes[String(myGhostId)];
      if (!myBox) return null;

      if (!state.peers.get(from)?.recvKey) {
        if (!state.sentHelloTo.has(from)) sendHelloTo(from);
        return null;
      }

      return decryptFrom(from, myBox);
    }

    return null;
  }

  function peerSecurityList() {
    const list = [];
    for (const pid of expectedPeerIds()) {
      const p = state.peers.get(String(pid));
      const hasSender = (state.peerSenderKeys.get(String(pid))?.size || 0) > 0;
      list.push({
        ghostId: String(pid),
        secure: !!(p && p.sendKey && p.recvKey),
        sender: !!hasSender,
        alg: p?.alg || "",
        fp: p?.fp || "",
      });
    }
    return list;
  }

  // Expose a small API to other files
  window.GM_E2EE = {
    VERSION,
    isSupported: hasWebCrypto,
    start,
    stop,
    handleHello,
    handleBox,
    helloTo,
    sendChat,
    receiveMsg,
    statusSummary,
    peerCount,
    secureCount,
    peerSecurityList,
    updatePeers,
    rekey,
  };
})();
