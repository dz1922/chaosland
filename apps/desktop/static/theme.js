(() => {
  const key = "chaosland.appearance";
  const system = matchMedia("(prefers-color-scheme: dark)");
  const stored = localStorage.getItem(key);
  let choice = stored === "dark" || stored === "light" ? stored : "system";
  const apply = () => {
    document.documentElement.dataset.theme = choice === "system" ? (system.matches ? "dark" : "light") : choice;
    for (const control of document.querySelectorAll("[data-theme-choice]")) control.value = choice;
  };
  apply();
  system.addEventListener("change", apply);
  if (window.chaosland.macTitleBar) document.documentElement.dataset.macTitlebar = "";
  document.addEventListener("DOMContentLoaded", () => {
    apply();
    for (const control of document.querySelectorAll("[data-theme-choice]")) {
      control.addEventListener("change", () => {
        choice = control.value;
        localStorage.setItem(key, choice);
        apply();
      });
    }
  });
})();
