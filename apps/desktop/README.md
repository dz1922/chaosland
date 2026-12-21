# chaosland 桌面工作台

左栏用来切换对话和工作区，中间保留当前页面，右栏可以问当前页面、查看数字出处。用 `Enter` 发送，用 `Shift+Enter` 换行；点一行持仓可把该标的带入右栏。侧栏和设置页都能切换深色、浅色或跟随系统。

对话记录保存在本机，正式账本和演示账本各有自己的记录。切换账本会清空没发送的文字、关闭数字出处，并放弃尚未确认的操作。用对话切换分组、币种或日期不会改变账本，可以点「撤销」恢复之前的视图。同步、保存报告、定时评估以及生成持仓逻辑建议都需要单独确认；本应用不提供交易功能。

## 打包与升级（macOS Apple Silicon）

- `pnpm package:mac`：打出 `release/mac-arm64/chaosland.app`、`chaosland-<版本>-arm64.zip` 和 `latest-mac.json`；`pnpm release:mac` 另外生成 `.dmg`。可加 `--version x.y.z`、`--out <目录>`、`--skip-dmg`、`--publish [发版目录]`、`--install [应用目录]`。设置了 `APPLE_SIGNING_IDENTITY` 时用该身份加强化运行时签名，否则本机临时签名；最后都必须通过 `codesign --verify --deep --strict`。
- 应用内升级只读本机：默认发版目录是 `~/Library/Application Support/chaosland/releases`（`--publish` 写到这里），也可以在设置页「选择安装包」。账本、持仓逻辑、截图、设置和钥匙串都在应用之外，升级只替换 `chaosland.app` 本身。
- 真机端到端核验：`node apps/desktop/scripts/e2e-mac-update.mjs --old <含旧版 chaosland.app 的目录> --new <新版发版目录>`，全程在 `/tmp` 的一次性目录里进行，不碰真实数据。
