(() => {
  "use strict";

  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* Frosted nav once the page scrolls */
  const nav = document.getElementById("nav");
  if (nav) {
    const onScroll = () => nav.classList.toggle("is-scrolled", window.scrollY > 8);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
  }

  /* Reveal sections as they enter the viewport */
  const revealItems = document.querySelectorAll("[data-reveal]");
  if (reduced || !("IntersectionObserver" in window)) {
    revealItems.forEach((el) => el.classList.add("is-in"));
  } else {
    document.querySelectorAll(".modes-grid, .grid-features").forEach((grid) => {
      [...grid.children].forEach((el, i) => el.style.setProperty("--d", `${i * 0.06}s`));
    });
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.classList.add("is-in");
          observer.unobserve(entry.target);
        }
      },
      { threshold: 0.12, rootMargin: "0px 0px -40px 0px" }
    );
    revealItems.forEach((el) => observer.observe(el));
  }

  /* Gentle parallax on the hero product shot (desktop only) */
  const browser = document.querySelector(".browser");
  if (browser && !reduced && window.matchMedia("(min-width: 761px)").matches) {
    let ticking = false;
    const update = () => {
      const y = Math.min(window.scrollY, 900);
      browser.style.setProperty("--parallax", `${(y * 0.07).toFixed(1)}px`);
      ticking = false;
    };
    window.addEventListener(
      "scroll",
      () => {
        if (ticking) return;
        ticking = true;
        requestAnimationFrame(update);
      },
      { passive: true }
    );
  }

  /* Pointer spotlight on cards */
  if (!reduced && window.matchMedia("(hover: hover)").matches) {
    document.querySelectorAll(".mode-card, .feature-card").forEach((card) => {
      card.addEventListener("pointermove", (event) => {
        const rect = card.getBoundingClientRect();
        card.style.setProperty("--mx", `${event.clientX - rect.left}px`);
        card.style.setProperty("--my", `${event.clientY - rect.top}px`);
      });
    });
  }

  /* Copy-to-clipboard buttons in code blocks */
  document.querySelectorAll("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const text = btn.getAttribute("data-copy") || "";
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = "Copied";
        btn.classList.add("is-copied");
        window.setTimeout(() => {
          btn.textContent = "Copy";
          btn.classList.remove("is-copied");
        }, 1600);
      } catch {
        /* Clipboard permissions denied: leave the button unchanged */
      }
    });
  });
})();
