# Spike 3：外壳选型

结论：**选 Electron**。host 从第一天起就作为独立进程运行，不放在 Electron 主进程里。

## 实测结果

Electron 45.7.0，跑在这台 Linux 机上，没有关闭 Chromium 的沙箱。代码是一次性的，放在 `~/chaosland-spikes/shell-electron/`。

| 要求 | 结果 | 要点 |
|---|---|---|
| AI 对话，带 spike 2a 的全套锁定 | 通过，跑了两次 | agent 只看到两个桩工具；子进程只拿到 5 个放行的环境变量（查过 `/proc/<pid>/environ`）。<br>反例测试 1：去掉 `tools: []` 后多出 29 个工具，应用当场杀掉 agent。<br>反例测试 2：绕过工具检查、再用诱导提示词，Bash、Read、WebSearch 的权限请求全部被拒。 |
| 用户功能页的沙箱（v3 预留） | 通过 | 页面里跑了 15 项自检，全部通过：外网请求、图片、WebSocket、`window.open` 都失败；`require`、`process`、IPC 都不存在；桥接只暴露 `getHoldings`；CSP 拦住了 eval。<br>对照组去掉 CSP 后，第二层网络过滤仍然拦下了 4 个请求。渲染进程开着 Seccomp。 |
| 关窗后在托盘里常驻、继续跑任务 | Linux 上通过 | 窗口关掉后，任务每 60 秒跑一次，共 3 次；点托盘图标，窗口恢复。 |
| 密钥加密存储（`safeStorage`） | Linux 上通过 | Mac 上的 Keychain 没测。 |

| 指标 | 数值 | 说明 |
|---|---|---|
| 热启动到首次绘制 | 中位 499 ms | — |
| 清掉磁盘缓存后启动 | 中位 2.27 s | 1.5 s 以上花在读 225 MB 的程序文件。这台机器用网络盘，Mac 的 SSD 会快很多。 |
| 空闲内存 | 263 MB（PSS） | 对话时，agent 相关进程另占 306 MB。 |
| 安装包 | 275 MB，未压缩 | 如果把 Claude CLI 打进包里，再加 299 MB。 |

## 改变设计的发现

spike 里，Claude 适配器是用 `ELECTRON_RUN_AS_NODE` 当作 Node 程序跑起来的。这要求打包时保留 RunAsNode 开关，而 Electron 建议正式版关掉这个开关。所以正式版：
1. **host 是独立进程**：用 Electron 的 `utilityProcess` 启动，通过本地 socket 和界面通信。将来把它挂到 launchd 下，只是打包方式的改变。
2. **agent 适配器的运行方式：随应用带一个签名的 Node。** 原来的另一个选项「由主进程用 `utilityProcess` 代为启动」已经被排除：`utilityProcess` 不给子进程标准输入（Electron 45.7.0 实测：`stdin value other than ignore is not supported`），而 ACP 适配器正是靠标准输入输出收发消息。见 04 §8 R。
3. **密钥**：`safeStorage` 只能在主进程里用，而写库、调连接器的是 host。所以 host 直接用原生 Keychain 模块（例如 `@napi-rs/keyring`）读写钥匙串，要在 Mac 上验证弹窗行为。

## 没选的方案（纸面评估）

- **Tauri**：包小、省内存。但这台机器的软件源里没有 webkit2gtk，无法在这里验证。系统 WebView 的行为（WKWebView 和 WebKitGTK 不一样）会直接影响 v3 的页面沙箱。另外 ACP 适配器是 Node 程序，Tauri 也得带一个 Node sidecar。
- **Swift 原生**：Mac 体验最好。但在 Linux 上没法构建和测试，开发只能全部搬到 Mac 上。v3 的用户页面照样需要 WebView，ACP 适配器照样需要 Node。
- **Electron 的代价**：263 MB 内存和 275 MB 安装包。T3 Code 本身就是 Electron，这个代价是可以接受的。

## 必须在真 Mac 上验证

- 签名和公证，包括 Claude CLI 和嵌套的 helper app。
- 关闭 RunAsNode 的加固版本。
- Keychain 弹窗。
- 菜单栏图标、隐藏 Dock 图标。
- 开机启动（SMAppService）。
- 睡眠唤醒后补跑任务。
- 在 Apple Silicon 上的冷启动时间和 `.app` 大小。
