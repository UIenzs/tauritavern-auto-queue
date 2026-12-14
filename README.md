# TauriTavern Auto-Send Queue（自动发送队列扩展）

专为 **TauriTavern（安卓 / 桌面端）** 与 **SillyTavern** 设计的第三方前端扩展：提前编辑好要发送的多条消息，AI 每回复完一条，自动缓冲几秒后发送下一条，不再需要一直盯着手机等回复。

## 核心功能

- **一键入队 & 批量拆分**：
  - 在聊天输入框旁点击 **入队图标**，直接把当前草稿加入队列。
  - 在队列面板中写多段消息并用 **空行隔开**，点击「按空行批量添加」可一次性拆分成多条排队消息。
- **自动续发状态机**：
  - 监听 SillyTavern / TauriTavern 原生 `GENERATION_ENDED` 事件，AI 回复结束后等待可配置的缓冲时间（默认 2.5 秒）自动发送下一条。
  - 发送时自动保护你主输入框里尚未发出的草稿，不会被覆盖。
- **安全熔断机制**：
  - 手动点击停止生成（`GENERATION_STOPPED`）→ 自动暂停队列。
  - AI 报错、超时或返回空内容 → 自动暂停队列并提示。
  - 切换角色或聊天记录（`CHAT_CHANGED`）→ 自动暂停并切换为对应会话的独立队列。
- **按会话独立持久化**：
  - 优先使用 TauriTavern 原生 `window.__TAURITAVERN__.api.chat.current.handle().store` 存储（不污染聊天记录），非 TauriTavern 环境自动降级至 `localStorage`。
- **移动端体验优化**：
  - 适配 TauriTavern 移动端内容视口与软键盘。
  - 支持运行中申请屏幕常亮（WakeLock）以及全部发完后的震动 / 提示音提醒。

## 在 TauriTavern 安卓端安装步骤

TauriTavern 内置了基于 Rust `gitoxide` 的第三方扩展安装器，**无需重新编译 APK**：

1. 在 GitHub 上新建一个 **公开（Public）** 仓库（例如 `tauritavern-auto-queue`）。
2. 将本目录中的 `manifest.json`、`index.js`、`style.css`、`README.md` 推送到该仓库的根目录：
   ```bash
   git init
   git add .
   git commit -m "feat: initial auto-send queue extension"
   git branch -M main
   git remote add origin https://github.com/<你的用户名>/<你的仓库名>.git
   git push -u origin main
   ```
3. 打开手机上的 **TauriTavern** → 进入 **扩展（Extensions）** → **安装扩展（Install Extension）**。
4. 粘贴仓库地址：`https://github.com/<你的用户名>/<你的仓库名>`（注意：不要带 `/tree/main` 或 `.git` 以外的多余路径，纯仓库 HTTPS 链接即可）。
5. 安装完成后重启或刷新界面，聊天输入框右侧会出现两个新图标：
   - **叠层图标**：将主输入框内容一键加入队列（输入框为空时打开面板）。
   - **列表图标（带数字角标）**：打开/管理自动发送队列，绿标代表运行中，黄标代表已暂停。

## 安卓端后台/息屏建议

- 如需在手机亮屏放置或短时切后台时保持连发，建议在安卓系统设置中进入 **应用信息 → TauriTavern → 电池**，将其设为 **无限制（允许后台运行）**。
- 队列面板的「⚙ 队列设置」中默认开启了 WakeLock（尝试保持屏幕常亮），可在挂机跑完多轮对话后自动释放。
