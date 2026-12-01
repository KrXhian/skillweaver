(function () {
  const STORAGE_KEY = "skillweaver-site-theme";
  const root = document.documentElement;
  const toggleBtn = document.getElementById("theme-toggle");
  const mediaQuery =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : null;

  function getSavedTheme() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      return saved === "dark" || saved === "light" ? saved : null;
    } catch (_) {
      return null;
    }
  }

  function resolveInitialTheme() {
    const saved = getSavedTheme();
    if (saved) return saved;
    if (mediaQuery && mediaQuery.matches) return "dark";
    return "light";
  }

  function applyTheme(theme, persist) {
    const normalized = theme === "dark" ? "dark" : "light";
    root.setAttribute("data-theme", normalized);
    if (toggleBtn) {
      const isDark = normalized === "dark";
      toggleBtn.setAttribute("aria-pressed", String(isDark));
      toggleBtn.setAttribute(
        "aria-label",
        isDark ? "Switch to light theme" : "Switch to dark theme"
      );
    }
    if (persist) {
      try {
        localStorage.setItem(STORAGE_KEY, normalized);
      } catch (_) {}
    }
  }

  applyTheme(resolveInitialTheme(), false);

  if (mediaQuery && typeof mediaQuery.addEventListener === "function") {
    mediaQuery.addEventListener("change", function (e) {
      if (!getSavedTheme()) {
        applyTheme(e.matches ? "dark" : "light", false);
      }
    });
  }

  if (toggleBtn) {
    toggleBtn.addEventListener("click", function () {
      const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
      applyTheme(next, true);
    });
  }

  // Mobile hamburger navigation
  const menuBtn = document.getElementById("nav-menu-toggle");
  const primaryNav = document.getElementById("primary-nav");
  if (menuBtn && primaryNav) {
    function setMenuOpen(open) {
      primaryNav.classList.toggle("is-open", open);
      menuBtn.setAttribute("aria-expanded", String(open));
    }

    menuBtn.addEventListener("click", function () {
      setMenuOpen(!primaryNav.classList.contains("is-open"));
    });

    primaryNav.querySelectorAll("a").forEach(function (link) {
      link.addEventListener("click", function () {
        setMenuOpen(false);
      });
    });

    document.addEventListener("click", function (e) {
      if (primaryNav.classList.contains("is-open") && !e.target.closest("header.topbar")) {
        setMenuOpen(false);
      }
    });

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && primaryNav.classList.contains("is-open")) {
        setMenuOpen(false);
        menuBtn.focus();
      }
    });

    window.addEventListener("resize", function () {
      if (window.innerWidth > 820 && primaryNav.classList.contains("is-open")) {
        setMenuOpen(false);
      }
    });
  }

  // Copy snippet buttons
  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        document.body.removeChild(ta);
        resolve();
      } catch (err) {
        document.body.removeChild(ta);
        reject(err);
      }
    });
  }

  document.querySelectorAll("[data-copy-target]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const targetId = btn.getAttribute("data-copy-target");
      const targetEl = targetId ? document.getElementById(targetId) : null;
      if (!targetEl) return;
      const original = btn.textContent;
      copyText(targetEl.textContent || "")
        .then(function () {
          btn.textContent = "Copied";
          window.setTimeout(function () {
            btn.textContent = original;
          }, 1800);
        })
        .catch(function () {});
    });
  });

  // Screenshot lightbox
  const zoomTriggers = document.querySelectorAll("[data-zoom-src]");
  if (zoomTriggers.length > 0) {
    const lightbox = document.createElement("div");
    lightbox.id = "shot-lightbox";
    lightbox.className = "lightbox";
    lightbox.hidden = true;
    lightbox.setAttribute("role", "dialog");
    lightbox.setAttribute("aria-modal", "true");
    lightbox.setAttribute("aria-label", "Screenshot preview");
    lightbox.innerHTML =
      '<div class="lightbox-dialog">' +
      '<div class="lightbox-top">' +
      '<span id="lightbox-caption"></span>' +
      '<button type="button" id="lightbox-close" class="lightbox-close">Close (Esc)</button>' +
      "</div>" +
      '<img id="lightbox-img" class="lightbox-img" alt="" />' +
      "</div>";
    document.body.appendChild(lightbox);

    const lbImg = document.getElementById("lightbox-img");
    const lbCaption = document.getElementById("lightbox-caption");
    const lbClose = document.getElementById("lightbox-close");
    let lastTrigger = null;

    function closeLightbox() {
      if (lightbox.hidden) return;
      lightbox.hidden = true;
      lbImg.removeAttribute("src");
      if (lastTrigger && typeof lastTrigger.focus === "function") {
        lastTrigger.focus();
      }
      lastTrigger = null;
    }

    zoomTriggers.forEach(function (trigger) {
      trigger.addEventListener("click", function () {
        lastTrigger = trigger;
        const src = trigger.getAttribute("data-zoom-src") || "";
        const caption = trigger.getAttribute("data-zoom-caption") || "";
        const innerImg = trigger.querySelector("img");
        lbImg.src = src;
        lbImg.alt = innerImg ? innerImg.alt : caption;
        lbCaption.textContent = caption;
        lightbox.hidden = false;
        lbClose.focus();
      });
    });

    lbClose.addEventListener("click", closeLightbox);
    lightbox.addEventListener("click", function (e) {
      if (e.target === lightbox) {
        closeLightbox();
      }
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && !lightbox.hidden) {
        closeLightbox();
      }
    });
  }

  // Download page helpers: ARM64 architecture detection + live latest release tag
  const primaryBtn = document.getElementById("primary-download-btn");
  const primaryLabel = document.getElementById("primary-download-label");
  if (primaryBtn && primaryLabel) {
    const ARM64_URL =
      "https://github.com/KrXhian/skillweaver/releases/latest/download/skillweaver-windows-arm64.exe";
    if (
      navigator.userAgentData &&
      typeof navigator.userAgentData.getHighEntropyValues === "function"
    ) {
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
