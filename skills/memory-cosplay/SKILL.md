---
name: memory-cosplay
description: 使用 Memory Cosplay 四层渐进式回忆 MCP 工具（memory_known / recall_search / recall_detail / recall_raw / memory_consolidate / memory_update_known）检索过往对话记忆、跨会话接续工作或整理保存新对话时使用。
---

# Memory Cosplay — Kelivo 渐进式回忆规范

本工具组提供独立的四层长期记忆与渐进式回忆（L1 长期认识 → L2 历史目录 → L3 详细经过与原子事实 → L4 原始对话与工具调用）。

## 一、跨会话接着干活（Work Handoff，优先触发）
当用户在新会话中说“继续干 / 接着上次做 / 做到哪了 / 上次那个报错怎么样了 / 接着修”等**跨会话接续干活**需求时，按以下低成本流程立即接手：
1. **第一跳先调 `memory_known`（默认 `include_recent=true`，可传 `persona=当前助手名`）**：
   - 该调用会自动零 API 成本从 `kelivo.db`（含 `-wal`）增量同步刚结束的会话状态；
   - 先看 `active_open_threads`（已整理章节中的未完待办、文件路径、卡点/下一步）；
   - 再看 `recent_sessions`（最近会话，即便上一轮用户忘记整理，`pending_messages`、`last_user`、`last_assistant`、`recent_tools` 也会直接给出上一轮尾声）。
2. **补全工作上下文（按需展开）**：
   - 若 `active_open_threads` 指向某章节 ID，先调 `recall_detail(chapter_ids=[...])` 取回完整改动文件、命令输出与验证结论；
   - 若上一轮尚未整理（`consolidated: false` 或有 `pending_messages > 0`），直接调 `recall_raw(conversation_id=..., include_tools=true)` 拉取最后几轮原文与工具参数/结果；
   - 若带“上次那个配置/报错”等关键词，用 `recall_search(query=..., context=当前任务语境, category='all', persona=当前助手名)` 定位章节（结果里会直接附带 `open_threads` 待办）。
3. **直接干活**：拿到文件路径、阻塞点与下一步后，先向用户用 1–2 句确认当前接手点，随后直接开始修改或验证，禁止向用户重复提问已记录的细节。

## 二、通用回忆与核实顺序
1. **L1 仅作入口提示（禁作“不存在”证明）**：先查 `memory_known(query=..., persona=当前助手名)`。只有 L1 已给出确切细节时才止步；凡缺具体细节、事件经过或未覆盖问题，必须继续调 `recall_search`。
2. **L2 目录定位（`recall_search`）**：默认保持 `category='all'`；遇到代词/模糊指代时，务必把当前对话语境传入 `context`；若多角色使用，传入 `persona` 隔离。若只查日期过滤返回 0 条，去掉 `since`/`until` 再查一次。
3. **L3 展开细节（`recall_detail`）**：批量传 `chapter_ids=[...]`（多角色时可同时传 `persona=当前助手名` 保持隔离）读取完整经过与 `Facts:`。返回结果已按时间从早到晚排列——遇到知识或状态更新，**一律以较晚日期用户的新陈述为准**（不要因为新陈述语气随口而退回旧记录）。
4. **L4 核对原话（`recall_raw`）**：需核对逐字措辞、工具入参与输出时，用 `raw_anchor` 或直接 `recall_raw(query=..., persona=当前助手名)` 回溯原文；均未命中时明确说不知道，禁止编造。

## 三、何时保存新记忆（省钱原则与工作交接）
- **收尾 / 交接时主动整理**：当用户说“写交接文档 / 准备开新对话 / 收尾了 / 明天继续”等结束信号时，在回复交接摘要的同时主动调一次 `memory_consolidate(limit_conversations=1, persona=当前助手名)`，把这轮做了什么、核验到哪个时间点、卡点与下一步直接落进 `open_threads`，避免下一轮还停在旧章节。
- **不要每轮都整理**：平时聊完单轮无需调用 `memory_consolidate`；仅在阶段性节点（改完模块/跑通测试）或上述收尾交接时整理一次。
- 整理工程/干活类会话时，确保关键路径、验证结论和未完事项被记录进 `open_threads`，方便下次秒级接续。
- 若用户仅说“记住这个偏好/路径/约定”，优先直接调 `memory_update_known`（注意 `explicit_user_confirmed` 仅在用户本轮明确表达确认时才设 `true`）。
- 若本地同时启用了其他独立记忆插件，按分工避免对同一段内容重复整理写入。
