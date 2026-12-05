(() => {
  try {
    const root = document.documentElement;
    const theme = localStorage.getItem("orby_mock_theme");
    if (theme === "dawn" || theme === "void") root.dataset.theme = theme;

    const saved = JSON.parse(localStorage.getItem("orby_exp_layout_v1") || "null");
    if (!saved || typeof saved !== "object") return;
    if (saved.railClosed && window.innerWidth > 820) root.classList.add("pre-rail-closed");
    if (saved.inspectorClosed && window.innerWidth > 1024) root.classList.add("pre-inspector-closed");

    const rawW = Number(saved.inspectorWidth);
    if (Number.isFinite(rawW)) {
      const maxW = Math.max(360, Math.min(840, window.innerWidth - 340));
      const clamped = Math.round(Math.max(280, Math.min(maxW, rawW)));
      root.style.setProperty("--pre-inspector-w", `${clamped}px`);
    }
  } catch {
    // Ignore storage errors during pre-paint boot
  }
})();
