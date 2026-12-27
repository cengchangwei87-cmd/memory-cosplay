# Memory Cosplay — 渐进式长期记忆 MCP 系统

基于 **Node.js 24 零 npm 依赖** 全栈构建的四层渐进式长期记忆系统（内置 `node:sqlite` + 原生 `zlib`），支持作为 MCP Server 接入 **Kelivo** 等桌面客户端，实现多助手 `persona` 隔离、零成本跨会话工作接续（Work Handoff）与低成本按需回忆。

## 核心架构（四层渐进式披露）

- **L1 长期认识 & 工作近况 (`memory_known` / `memory_update_known` / `memory://known`)**
  - 保存经多会话交叉印证的稳定认识与偏好（不把单次偶发事件直接升格）；支持 `Dreaming` 综合、纠偏与章节演化链（`supersede_chapters`）。
  - 针对 Kelivo 工作场景：默认附带 `active_open_threads`（未完待办、文件路径与阻塞点）与 `recent_sessions`（最近会话尾声、`pending_messages`、`recent_tools`），且在读操作前**零 API 成本**自动从 `kelivo.db`（含 `-wal`）同步刚结束的会话。
- **L2 历史目录 (`recall_search`)**
  - 混合检索：**SQLite External-Content FTS5 `trigram` + 中文二字回退 + 整词边界 ASCII `GLOB` + 上下文向量点积 + 跨会话多样性重排**；同时展示章节自带的 `open_threads` 待办与 `superseded_by` 更新线索。
- **L3 详细回忆 (`recall_detail`)**
  - 按时间从早到晚批量展开章节 `Facts:` 原子事实、完整经过与前后相邻时间线。
- **L4 原始对话 (`recall_raw`)**
  - 按章节锚点或多词匹配回溯逐字原话，并按 `turn_index` + `parent_msg_id` 恢复工具调用入参与返回（对 DSH 会话支持从 `.zstd` 原文件按需懒加载工具负载）。

## 环境要求

- **Node.js `>= 24.0.0`**（零第三方 npm 依赖）
- **大模型与向量接口**：默认适配阿里云百炼兼容模式（`DASHSCOPE_API_KEY`、`qwen-flash` + `text-embedding-v4`），也可在 `config.local.json` 中指向任意兼容 OpenAI Chat Completions & Embeddings 的接口（`bailian.baseUrl`）。仅检索历史与跨会话读取 `kelivo.db` **不消耗 API Token**。

## 快速开始

```powershell
git clone https://github.com/cengchangwei87-cmd/memory-cosplay.git
cd memory-cosplay

# 1. 配置 API Key（写入本目录 .env，已被 .gitignore 忽略）
# DASHSCOPE_API_KEY=sk-...

# 2. 按需创建本地配置（如仅用于 Kelivo，可复制 config.example.json 为 config.local.json，
#    设 sources.enableDsh = false；kelivoDbPath 留空默认自动探测 %APPDATA%\com.psyche\kelivo\kelivo.db）

# 3. 若你的 Kelivo 已有大量历史老对话，想零花费从当前节点重新开始记录：
node src/cli.mjs baseline-kelivo

# 4. 运行本地零成本自动化验收测试（全程在系统临时目录运行，不碰本地数据）
node tests/run_tests.mjs
```

## 常用 CLI 命令

```powershell
# 手动从数据源同步原始消息（零 LLM API 花费）
node src/cli.mjs import-all

# 分批整理未归档会话章节（支持 --limit / --source / --category / --persona / --conversation）
node src/cli.mjs consolidate --limit 1

# 为新增章节补齐上下文向量
node src/cli.mjs embed-chapters

# 运行 Dreaming 综合：提炼候选认识 / 跨会话印证升格 / 标记旧章节演化
node src/cli.mjs dream --limit 20

# 查看四层状态与检索调试
node src/cli.mjs known --include-candidates --persona "默认助手"
node src/cli.mjs search "关键词" --context "当前任务语境" --persona "默认助手"
node src/cli.mjs status
```

## 接入 Kelivo（MCP + Skill）

在 **Kelivo 设置 → MCP → STDIO** 新增条目（含空格路径需加引号）：

- **名称**：`memory-cosplay`
- **命令**：`node`（或完整路径如 `C:\Program Files\nodejs\node.exe`）
- **参数**：`'<你的项目路径>\src\mcp_server.mjs'`
- **环境变量**：`DASHSCOPE_API_KEY`（也可不填，服务端会自动读取项目根目录下的 `.env`）

同时可将仓库内置的技能文件 [skills/memory-cosplay/SKILL.md](skills/memory-cosplay/SKILL.md) 复制到 Kelivo 的技能目录（Windows 默认为 `%APPDATA%\com.psyche\kelivo\skills\memory-cosplay\SKILL.md`），让助手遵循“L1 入口 + `active_open_threads` / `recent_sessions` 跨会话秒接续 → L2 → L3 → L4”以及“仅在阶段收尾整理”的省钱工作流。

<details>
<summary>可选：挂载到 DeepSeek Harness (DSH)</summary>

在 DSH 配置文件（如 `~\.deepseek\profiles\desktop\cordis.patch.yml`）中按需追加 MCP 区块即可与其它记忆工具完全隔离运行：

```yaml
- insert:
    - id: mcp-memory-cosplay
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: memory-cosplay
        transport: stdio
        command: 'node'
        args:
          - '<你的项目路径>\src\mcp_server.mjs'
        toolCallTimeoutMs: 120000
```

</details>

## 多助手 `persona` 隔离语义

当前采用 **“角色隔离 + 空 `persona` 历史数据共享”** 模型：
- 传入 `persona` 时，L1 `memory_known` / `memory://known?persona=<助手名>`、L2 `recall_search`、L3 `recall_detail`、L4 `recall_raw` 均会排除其他角色的数据，并兼容 `persona = ''` 的历史未分类记录；
- `memory_update_known` 在非 `global` scope 下校验目标记忆与证据章节的 `persona` 一致性（`mark_outdated` 传入 `persona` 时同样校验；省略 `persona` 时保留全局维护/管理员语义）；
- `Dreaming` 使用独立水位线键 `dream:last_chapter_rowid:<persona>`，互不跳过。

## 外部基准测试成绩（历史版本实测记录）

| 基准 | 测试规模 | 核心指标 |
| --- | --- | --- |
| LongMemEval-Oracle | 28 题 | 准确率 `82.14%`（`23/28`），会话召回 `RecAny = 100%` / `RecAll = 100%` |
| LongMemEval-S（全文干扰） | 7 桶 × 40–55 会话 | `RecAny = 100%`，准确率 `71.43%`–`85.71%` |
| LoCoMo | 36 题 | 总分 `75.00%`（`27/36`），非陷阱 Cat 1–4 达 `75.00%`（`21/28`） |

> 复现说明：`longmemeval_s_cleaned.json` 与 `locomo10.json` 因体积与许可未提交到仓库。请自行获取官方数据集后通过 `LONGMEMEVAL_S_PATH` / `--data` 参数运行 `benchmarks/run_longmemeval_s.mjs` 或 `benchmarks/run_locomo.mjs`（默认无外部数据时，`benchmarks/run_chinese_rp.mjs` 会回退到内置 3 条虚构样例）。上表为早期版本在百炼兼容接口上的历史实测记录，仓库内 GitHub Actions 仅执行零花费本地 mock 回归测试（`node tests/run_tests.mjs`）。

## License

[MIT](LICENSE)
