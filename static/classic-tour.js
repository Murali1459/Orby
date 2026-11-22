// First-run nudge in the classic UI: spotlights the "Experimental UI" pill and
// offers a way in. Non-blocking (the spotlight is paint-only), shown once per
// browser, replayable with ?tour=1.

const DONE_KEY = "orby_classic_tour_done";
const FORCED = new URLSearchParams(location.search).has("tour");

function start() {
  let root = null;
  let shade = null;
  let card = null;
  let target = null;
  let frame = 0;
  let closed = false;
  let lastFocus = null;

  const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));

  function build() {
    target = document.querySelector(".experimental-ui-link");
    if (!target) return;

    lastFocus = document.activeElement;
    root = document.createElement("div");
    root.className = "ctour-root";
    root.innerHTML = `
      <div class="ctour-shade"></div>
      <div class="ctour-card" role="dialog" aria-labelledby="ctour-title" aria-describedby="ctour-body">
        <div class="ctour-eyebrow"><span class="ctour-new">New</span><span>Experimental UI</span></div>
        <h3 id="ctour-title">Orby's new look</h3>
        <p id="ctour-body">The new UI is in orbit. Come take a look — no spacesuit required.</p>
        <div class="ctour-foot">
          <button type="button" class="ctour-skip">Not now</button>
          <a class="ctour-open" href="/experimental/">Beam me up <span aria-hidden="true">→</span></a>
        </div>
      </div>`;
    document.body.appendChild(root);

    shade = root.querySelector(".ctour-shade");
    card = root.querySelector(".ctour-card");

    root.querySelector(".ctour-skip").addEventListener("click", finish);
    root.querySelector(".ctour-open").addEventListener("click", markDone);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("click", onAppClick, true);
    window.addEventListener("resize", track);
    document.addEventListener("scroll", track, true);

    target.classList.add("is-tour-target");
    requestAnimationFrame(() => {
      root.classList.add("is-open");
      position();
      root.querySelector(".ctour-open").focus({ preventScroll: true });
    });
  }

  function position() {
    if (closed || !root || !target) return;
    const rect = target.getBoundingClientRect();
    const pad = 4;
    shade.style.left = `${rect.left - pad}px`;
    shade.style.top = `${rect.top - pad}px`;
    shade.style.width = `${rect.width + pad * 2}px`;
    shade.style.height = `${rect.height + pad * 2}px`;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const edge = 16;
    const gap = 14;
    const cw = card.offsetWidth;
    const ch = card.offsetHeight;
    const left = clamp(rect.right - cw, edge, vw - cw - edge);
    const top = rect.bottom + gap + ch <= vh - edge ? rect.bottom + gap : clamp(rect.top - gap - ch, edge, vh - ch - edge);

    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
    card.style.setProperty("--caret", `${clamp(rect.left + rect.width / 2 - left, 20, cw - 20)}px`);
  }

  function track() {
    if (closed || !root || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      position();
    });
  }

  function onKey(event) {
    if (closed) return;
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    finish();
  }

  function onAppClick(event) {
    if (closed) return;
    if (event.target.closest?.(".experimental-ui-link")) markDone();
  }

  function markDone() {
    try { localStorage.setItem(DONE_KEY, "1"); } catch { /* storage may be blocked */ }
  }

  function finish() {
    if (closed) return;
    closed = true;
    markDone();
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("click", onAppClick, true);
    window.removeEventListener("resize", track);
    document.removeEventListener("scroll", track, true);
    if (frame) cancelAnimationFrame(frame);
    if (target) target.classList.remove("is-tour-target");
    if (root) {
      root.classList.remove("is-open");
      const node = root;
      window.setTimeout(() => node.remove(), 200);
    }
    if (lastFocus && typeof lastFocus.focus === "function") lastFocus.focus({ preventScroll: true });
  }

  // Give the shell a beat to settle so the pill is measured where it will stay.
  const MAX_WAIT_MS = 8000;
  let waitedMs = 0;
  const wait = () => {
    const el = document.querySelector(".experimental-ui-link");
    if (el && el.offsetParent !== null) return window.setTimeout(build, 500);
    waitedMs += 120;
    if (waitedMs > MAX_WAIT_MS) return;
    window.setTimeout(wait, 120);
  };
  wait();
}

let seen = false;
try { seen = localStorage.getItem(DONE_KEY) === "1"; } catch { /* storage may be blocked */ }
if (FORCED || !seen) start();
