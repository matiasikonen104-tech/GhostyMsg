// index.js
// TV-dying glitch -> collapse (NO ring) -> wait -> 404 hold -> recover.
// Fixed: Perfect color match. Syncs Contrast (0.88) and Opacity (0.95) with CSS.

(() => {
  const titleEl = document.getElementById("heroTitle");
  const btn = document.getElementById("enterRoomBtn");

  const DEBUG = new URLSearchParams(location.search).has("debug");

  if (!titleEl) {
    if (DEBUG) console.warn("[GhostyMsg] heroTitle not found.");
    return;
  }

  const BASE_TEXT =
    titleEl.getAttribute("data-text") ||
    titleEl.textContent ||
    "What happens here, disappears.";

  const ERROR_TEXT = "404 — not found";

  // Ensure start state matches CSS
  titleEl.textContent = BASE_TEXT;

  if (btn) {
    btn.addEventListener("click", () => {
      window.location.href = "app.html";
    });
  }

  const GLYPHS = "░▒▓█▌▐▀▄┼╳╱╲<>[]{}()—_#@*+~";
  const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const pick = (s) => s[Math.floor(Math.random() * s.length)];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function scramble(text, intensity = 0.12) {
    let out = "";
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === " ") {
        out += " ";
        continue;
      }
      out += Math.random() < intensity
        ? (Math.random() < 0.55 ? pick(GLYPHS) : pick(ALPHA))
        : ch;
    }
    return out;
  }

  // Resets to CSS defaults (Matte Silver)
  function resetVisual() {
    titleEl.style.transform = "";
    titleEl.style.filter = "";  // Clears JS filter so CSS contrast(0.88) takes over
    titleEl.style.opacity = ""; // Clears JS opacity so CSS opacity: 0.95 takes over
  }

  let isRunning = false;

  async function runSequence(reason = "scheduled") {
    if (isRunning) return;
    isRunning = true;
    if (DEBUG) console.log(`[GhostyMsg] glitch start (${reason})`);

    /* ---- Phase A: dying TV flicker ---- */
    const flickerMs = 320 + Math.random() * 220; 
    const start = performance.now();

    resetVisual();
    
    // Explicitly match CSS values to prevent jumping
    titleEl.style.opacity = "0.95"; 
    // We allow a TINY contrast boost during glitch (1.0 vs 0.88) just for effect, 
    // but keep it very close to the matte look.
    titleEl.style.filter = "contrast(1.0)"; 

    titleEl.textContent = scramble(BASE_TEXT, 0.22);
    titleEl.style.transform = `translate(${(Math.random() - 0.5) * 3}px, ${(Math.random() - 0.5) * 3}px)`;
    await sleep(60);

    while (performance.now() - start < flickerMs) {
      titleEl.textContent = scramble(BASE_TEXT, 0.08 + Math.random() * 0.18);
      titleEl.style.transform =
        `translate(${(Math.random() - 0.5) * 2}px, ${(Math.random() - 0.5) * 2}px)`;
      await sleep(28 + Math.random() * 38);
    }

    /* ---- Phase B: collapse to nothing ---- */
    const shrinkDur = 520 + Math.random() * 180;
    const t0 = performance.now();

    titleEl.textContent = BASE_TEXT;
    
    // Base opacity matches CSS (0.95)
    const baseOpacity = 0.95; 

    while (true) {
      const t = (performance.now() - t0) / shrinkDur;
      if (t >= 1) break;

      const s = Math.max(0.01, 1 - t);
      const blur = (t * 2.2).toFixed(2);

      titleEl.style.transform =
        `translate(${(Math.random() - 0.5) * 1.4}px, ${(Math.random() - 0.5) * 1.4}px) scale(${s})`;
      
      // Fade out from 0.95
      titleEl.style.opacity = String(baseOpacity * (1 - t));
      // Keep contrast stable during collapse
      titleEl.style.filter = `contrast(0.88) blur(${blur}px)`;

      await sleep(16);
    }

    /* ---- Phase B.5: silent pause before error ---- */
    resetVisual();
    titleEl.textContent = "";
    titleEl.style.opacity = "0.0";
    await sleep(2000); 

    /* ---- Phase C: 404 hold ---- */
    // HERE IS THE FIX: Ensure exact match to CSS
    resetVisual();
    titleEl.style.opacity = "0.95"; 
    titleEl.style.filter = "contrast(0.88)"; // Matches index.css exactly
    titleEl.textContent = ERROR_TEXT;

    await sleep(8000); 

    /* ---- Phase D: recover ---- */
    // Clear everything so it falls back to CSS rules
    resetVisual(); 
    titleEl.textContent = BASE_TEXT;

    isRunning = false;
    if (DEBUG) console.log("[GhostyMsg] glitch end");
  }

  /* ---- Scheduling ---- */
  const FORCE_FIRST_RUN = true;

  function scheduleNext() {
    const min = 9000;
    const max = 22000;
    const delay = min + Math.random() * (max - min);

    setTimeout(async () => {
      if (Math.random() < 0.7) await runSequence("scheduled");
      scheduleNext();
    }, delay);
  }

  // Start sequence
  setTimeout(async () => {
    if (FORCE_FIRST_RUN) await runSequence("first-run");
    scheduleNext();
  }, 4000); 
})();