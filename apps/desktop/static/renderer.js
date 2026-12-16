const output = document.getElementById("health");

window.chaosland.health().then(
  (health) => {
    output.dataset.status = health.status;
    output.dataset.pid = String(health.pid);
    output.textContent = `正常（host 进程 ${health.pid}，数据库 ${health.db.journalMode}）`;
  },
  (error) => {
    output.dataset.status = "error";
    output.textContent = `连接失败：${error.message}`;
  },
);
