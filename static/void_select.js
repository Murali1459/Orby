(() => {
  "use strict";

  let menuSeq = 0;
  let openMenu = null;
  const instances = new WeakMap();

  const esc = (v) =>
    String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

  const chevronSVG = `<svg class="cs-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;
  const checkSVG = `<svg class="cs-check" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg>`;

  function close({ focus = false } = {}) {
    if (!openMenu) return;
    const { trigger, host, menu } = openMenu;
    trigger.setAttribute("aria-expanded", "false");
    host.classList.remove("cs-open");
    menu.remove();
    openMenu = null;
    if (focus) trigger.focus({ preventScroll: true });
  }

  function syncSelect(select) {
    const inst = instances.get(select);
    if (!inst) return;
    const opt = select.options[select.selectedIndex] || select.options[0];
    const text = opt ? opt.textContent.trim() : "Select…";
    if (inst.label.textContent !== text) inst.label.textContent = text;
    inst.trigger.title = text;
    inst.trigger.disabled = select.disabled;
    if (select.getAttribute("aria-label")) {
      inst.trigger.setAttribute("aria-label", `${select.getAttribute("aria-label")}: ${text}`);
    }
    if (select.disabled && openMenu?.select === select) close();
  }

  function positionMenu(trigger, menu) {
    const rect = trigger.getBoundingClientRect();
    const maxW = Math.min(440, window.innerWidth - 16);
    menu.style.minWidth = `${Math.min(Math.max(rect.width, 150), maxW)}px`;
    menu.style.maxWidth = `${maxW}px`;
    const width = Math.min(Math.max(Math.ceil(menu.scrollWidth) + 8, rect.width, 150), maxW);
    menu.style.width = `${width}px`;
    const left = Math.round(Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)));
    const height = Math.min(menu.scrollHeight, 260);
    const below = rect.bottom + 5;
    const above = rect.top - height - 5;
    menu.style.left = `${left}px`;
    menu.style.top = `${below + height > window.innerHeight - 8 && above > 8 ? above : below}px`;
  }

  function open(select, initialDir = 0) {
    const inst = instances.get(select);
    if (!inst || select.disabled) return;
    const { trigger, host } = inst;
    close();

    const menu = document.createElement("div");
    menu.className = "cs-menu";
    menu.id = `cs-menu-${++menuSeq}`;
    menu.setAttribute("role", "listbox");
    menu.tabIndex = -1;
    menu.innerHTML = [...select.options]
      .map((opt, idx) => `<div class="cs-option" id="${menu.id}-opt-${idx}" role="option" data-index="${idx}" aria-selected="${idx === select.selectedIndex}" aria-disabled="${opt.disabled ? "true" : "false"}" title="${esc(opt.textContent)}"><span>${esc(opt.textContent)}</span>${checkSVG}</div>`)
      .join("");
    document.body.appendChild(menu);

    positionMenu(trigger, menu);
    trigger.setAttribute("aria-expanded", "true");
    host.classList.add("cs-open");
    menu.focus({ preventScroll: true });

    const optionEls = [...menu.querySelectorAll(".cs-option")];
    let active = initialDir < 0 ? optionEls.length - 1 : Math.max(0, select.selectedIndex);
    const setActive = (idx) => {
      if (!optionEls.length) return;
      active = Math.max(0, Math.min(idx, optionEls.length - 1));
      optionEls.forEach((el, i) => el.classList.toggle("is-active", i === active));
      const el = optionEls[active];
      if (el) {
        menu.setAttribute("aria-activedescendant", el.id);
        el.scrollIntoView({ block: "nearest" });
      }
    };
    setActive(active);

    const choose = (idx) => {
      const opt = select.options[idx];
      if (!opt || opt.disabled) return;
      if (select.selectedIndex !== idx) {
        select.selectedIndex = idx;
        select.dispatchEvent(new Event("input", { bubbles: true }));
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
      syncSelect(select);
      close({ focus: true });
    };

    menu.addEventListener("click", (e) => {
      const item = e.target.closest(".cs-option");
      if (item) choose(Number(item.dataset.index));
    });
    menu.addEventListener("pointermove", (e) => {
      const item = e.target.closest(".cs-option");
      if (item) setActive(Number(item.dataset.index));
    });
    menu.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActive(active + 1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActive(active - 1);
      } else if (e.key === "Home") {
        e.preventDefault();
        setActive(0);
      } else if (e.key === "End") {
        e.preventDefault();
        setActive(optionEls.length - 1);
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        choose(active);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close({ focus: true });
      } else if (e.key === "Tab") {
        close();
      }
    });

    openMenu = { select, trigger, host, menu };
  }

  function enhanceOne(select) {
    if (!select || select.dataset.csEnhanced === "1" || !select.parentElement) return;
    select.dataset.csEnhanced = "1";

    const host = document.createElement("span");
    host.className = "cs-host";
    select.parentElement.insertBefore(host, select);
    host.appendChild(select);

    select.classList.add("cs-native");
    select.tabIndex = -1;
    select.setAttribute("aria-hidden", "true");

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "cs-trigger";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.innerHTML = `<span class="cs-label"></span>${chevronSVG}`;
    host.appendChild(trigger);

    const label = trigger.querySelector(".cs-label");
    instances.set(select, { host, trigger, label });
    syncSelect(select);

    select.addEventListener("change", () => syncSelect(select));
    select.addEventListener("input", () => syncSelect(select));
    select.addEventListener("cs-sync", () => syncSelect(select));

    const obs = new MutationObserver(() => syncSelect(select));
    obs.observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });

    trigger.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (openMenu?.select === select) close({ focus: true });
      else open(select);
    });
    trigger.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        open(select, e.key === "ArrowUp" ? -1 : 0);
      }
    });
  }

  function enhance(root = document) {
    if (!root) return;
    if (root.tagName === "SELECT") {
      enhanceOne(root);
      return;
    }
    root.querySelectorAll?.("select").forEach(enhanceOne);
  }

  function sync(root = document) {
    if (!root) return;
    if (root.tagName === "SELECT") {
      syncSelect(root);
      return;
    }
    root.querySelectorAll?.("select").forEach(syncSelect);
  }

  document.addEventListener("pointerdown", (e) => {
    if (!openMenu) return;
    if (openMenu.menu.contains(e.target) || openMenu.trigger.contains(e.target)) return;
    close();
  });
  window.addEventListener("resize", () => close());

  window.OrbySelect = { enhance, sync, close };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => enhance(document));
  } else {
    enhance(document);
  }
})();
