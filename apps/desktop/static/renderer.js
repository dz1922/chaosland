const output = document.getElementById("health");

window.chaosland.health().then(
  (health) => {
    output.dataset.status = health.status;
    output.dataset.pid = String(health.pid);
    output.textContent = "已就绪";
  },
  () => {
    output.dataset.status = "error";
    output.textContent = "暂时无法启动";
  },
);
