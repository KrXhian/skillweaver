(function () {
  const STORAGE_KEY = "skillweaver-site-theme";
  const root = document.documentElement;
  const toggleBtn = document.getElementById("theme-toggle");

  function readStoredTheme() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      return saved === "dark" || saved === "light" ? saved : "light";
    } catch (_) {
      return "light";
    }
  }

  function applyTheme(theme, persist) {
    const normalized = theme === "dark" ? "dark" : "light";
    root.setAttribute("data-theme", normalized);
    if (toggleBtn) {
      toggleBtn.setAttribute("aria-checked", String(normalized === "dark"));
    }
    if (persist) {
      try {
        localStorage.setItem(STORAGE_KEY, normalized);
      } catch (_) {}
    }
  }

  applyTheme(readStoredTheme(), false);

  if (toggleBtn) {
    toggleBtn.addEventListener("click", function () {
      const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
      applyTheme(next, true);
    });
  }

  const primaryBtn = document.getElementById("primary-download-btn");
  const primaryLabel = document.getElementById("primary-download-label");
  if (primaryBtn && primaryLabel) {
    const ARM64_URL =
      "https://github.com/KrXhian/skillweaver/releases/latest/download/skillweaver-windows-arm64.exe";
    if (navigator.userAgentData && typeof navigator.userAgentData.getHighEntropyValues === "function") {
      navigator.userAgentData
        .getHighEntropyValues(["architecture"])
        .then(function (hints) {
          const platform = String(navigator.userAgentData.platform || "");
          const arch = String(hints && hints.architecture ? hints.architecture : "").toLowerCase();
          if (/windows/i.test(platform) && arch === "arm") {
            primaryBtn.href = ARM64_URL;
            primaryLabel.textContent = "Download for Windows (ARM64)";
          }
        })
        .catch(function () {});
    }
  }

  const versionEl = document.getElementById("release-version");
  if (versionEl && typeof fetch === "function") {
    fetch("https://api.github.com/repos/KrXhian/skillweaver/releases/latest", {
      headers: { Accept: "application/vnd.github+json" }
    })
      .then(function (res) {
        return res.ok ? res.json() : null;
      })
      .then(function (data) {
        if (data && typeof data.tag_name === "string" && data.tag_name.trim()) {
          versionEl.textContent = "Latest release: " + data.tag_name.trim();
          versionEl.hidden = false;
        }
      })
      .catch(function () {});
  }
})();
