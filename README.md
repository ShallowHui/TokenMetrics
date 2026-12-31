<div align="center">
  <img src="assets/logo.svg" alt="Token Metrics Logo" width="88" height="88" />
  <h1>Token Metrics</h1>
  <p>
    <strong>轻量、零依赖、100% 本地只读的 Google Antigravity 原生侧边栏遥测插件</strong><br />
    实时查看 <strong>Token 输出速度 (tok/s)</strong>、<strong>首字延迟 (TTFT)</strong>、<strong>缓存命中率</strong>、<strong>Token 使用量</strong> 与 <strong>官方 API 估算费用</strong>
  </p>
</div>

---

## 简介

**Token Metrics** 是专为 **Google Antigravity** 桌面端打造的原生 Sidecar 侧边栏（Auxiliary Pane）监控插件。它直接以**严格只读**方式解析 Antigravity 落盘在本地的对话遥测数据库，无需代理、无需额外安装 npm 依赖、不消耗任何模型 Token，也不向外部发送任何网络请求。

> **English Summary**: *Token Metrics* is a zero-dependency, 100% local read-only native sidecar plugin for Google Antigravity. It mounts in the right-hand Side Pane to monitor streaming token output speed (`tok/s`), Time-to-First-Token (`TTFT`), prompt cache hit rate (`%`), token usage breakdowns, and official API cost estimation across current and historical conversations.

---

## 核心特性

- **聚焦五项核心指标，无冗余干扰**：
  1. **Token 输出速度 (`tok/s`)**：流式加权平均速度、中位数（P50）、峰值及端到端速度（含 TTFT），自动过滤 `< 0.25s` 的单包短突发调用，避免速率失真。
  2. **首字延迟 (`TTFT`)**：平均值、中位数（P50）、高分位（P95）及最快响应时间。
  3. **缓存命中率 (`Cache Hit Rate`)**：累计缓存读取占比与排除首轮冷启动后的暖缓存命中率，实时掌握 Prompt Prefix Cache 效率。
  4. **Token 使用量统计**：四段式构成拆解（缓存读取 / 新增输入 / 思考输出 / 正文输出），支持按模型对比与历史对话明细下钻。
  5. **官方 API 估算费用 (`USD`)**：纯本地内置 Antigravity 当前支持的 6 款模型（Gemini 4 Carbon / Neon / Hydrogen / Helium 与 Claude Opus / Sonnet 5.5）官方 Standard Pay-As-You-Go API 单价表，实时核算总费用、输入/输出费、缓存已省金额与四段费用构成，未收录模型明确标注缺口。
- **一体化 Telemetry Stage 界面**：
  - 顶部大号主读数 + 3 项分组副指标 + 平滑三次贝塞尔 SVG 曲线 / 构成堆叠柱状图（带悬停十字准星与详细浮层）+ 底部 5 项联动切换底座（窄侧边栏自适应 2+2+1 排版，宽屏单行 5 列）。
  - 切换至「估算费用」时，主舞台正下方自动展示当前模型「官方参考定价」（支持一键展开全量价目表），下方「Token 构成」同步切换为「费用构成」。
  - 自动继承 Antigravity 宿主明暗主题与字体变量，窄侧边栏自适应排版，无横向滚动条。
- **双维度分析与钻取**：
  - **当前对话**：自动绑定当前打开的会话，查看逐轮调用记录（速度、TTFT、缓存命中、输入/输出拆解、流式时长、单轮费用）。
  - **全局统计**：支持 `今日 / 7天 / 30天 / 全部` 时间范围与按模型筛选，支持按最近 / 按用量 / 按费用排序、点击历史对话下钻查看逐轮指标，或直接跳转回对应对话。
- **极致轻量与低开销**：
  - **零外部 npm 依赖**：仅使用 Node.js 22 内置 `node:sqlite` 与 Antigravity 自带 `sidecar_sdk`。
  - **按需解析 + 内存缓存**：未打开面板时后端完全静默；打开后采用 `.db` / `.db-wal` 文件指纹缓存与 ETag 增量轮询，无新数据时不重读 SQLite。
  - **零业务落盘**：不写入任何本地数据库或缓存文件，也不读取或修改 Antigravity 配置文件。

---

## 环境要求

- **Google Antigravity Desktop App**（内置 Sidecar 运行时与 Node.js 22 环境）
- 支持 **Windows / macOS / Linux**
- 如需在本地自行运行单元测试、安装脚本或打包脚本，需本机安装 **Node.js >= 22.5.0**（仅安装插件使用无需额外配置）

---

## 安装方式

> **注意**：Antigravity 仅在**全局插件目录**（`~/.gemini/config/plugins/`）下运行 Sidecar 插件，请勿仅安装到工作区 `.agents/plugins/`。

1. 前往本仓库 **Releases** 页面下载最新的 `token-metrics-v*.zip` 压缩包。
2. 将压缩包解压到 Antigravity 全局插件目录：
   - **Windows**：`%USERPROFILE%\.gemini\config\plugins\`
   - **macOS / Linux**：`~/.gemini/config/plugins/`
3. 确认解压后的目录结构为 `.../plugins/token-metrics/plugin.json` 即可（无需 `npm install` 或任何构建步骤）。

---

## 启用与使用

1. **确认插件已启用**：在 Antigravity 左侧栏进入 **Plugins → Installed**，确认 **Token Metrics** 处于开启状态。
   *(首次安装后若桌面端 UI 缓存暂未显示该插件，重启一次 Antigravity 即可。)*
2. **打开侧边栏面板**：在任意对话右上角辅助面板（Side Pane）点击 **`+`** 按钮，选择 **Token Metrics**。
3. **日常操作**：
   - 顶栏切换 **当前对话** / **全局**（全局下可按 `今日 / 7天 / 30天 / 全部` 及模型筛选）。
   - 点击主舞台底部的 **输出速度 / 首字延迟 / 缓存命中 / Token 总量 / 估算费用**，主读数、主题色温、交互趋势图与构成拆解实时联动切换。
   - 在 **全局** 视图中点击任意模型行可一键筛选；点击任意历史对话行可下钻查看逐轮详情，点击右侧跳转图标可直接切换到该对话。

---

## 指标口径说明

| 指标 | 计算公式 / 口径说明 |
| :--- | :--- |
| **流式输出速度 (`tok/s`)** | 单轮 `outputTokens / streamSec`；汇总使用总输出除以总流式时长的**加权均值**，同时展示中位数（P50）与峰值。 |
| **短突发过滤 (`突发`)** | 流式耗时 `< 0.25s` 的极短单包响应（例如极简工具调用）不计入中位与峰值流式速度，在逐轮列表中标记为 `突发`（悬停可查看原始耗时与速率）。 |
| **端到端速度 (`E2E`)** | `outputTokens / (TTFT + streamSec)`，反映包含首字等待在内的真实体感吞吐。 |
| **首字延迟 (`TTFT`)** | 优先读取 `gen_metadata` 中纳秒级 `TTFT` 时长；缺失时自动回退为对应步骤的 `viewable_at - created_at`。 |
| **缓存命中率** | `cacheRead / (uncachedInput + cacheRead + cacheWrite)`；同时统计排除首轮冷启动后的**暖缓存命中率**。 |
| **Token 构成** | 输入拆分为**缓存读取**与**新增输入**（含缓存写入）；输出拆分为**思考输出**与**正文输出**。逐轮行中 `入 A / B` 表示 `缓存读取 / 新增输入`，`出 C / D` 表示 `思考输出 / 正文输出`。 |
| **估算费用 (`USD`)** | 基于内置官方 Standard Pay-As-You-Go API 基础上下文美元单价逐轮估算（基准日期 `2026-12-31`，来源：Google Gemini Developer API / Vertex AI / Antigravity PAYG 与 Anthropic 官方定价文档）：`新增输入 (uncachedInput + cacheWrite) × 输入单价 + 缓存读取 × 缓存读单价 + 总输出 (含思考) × 输出单价`；**缓存已省** = `缓存读取 × (输入单价 - 缓存读单价)`。不叠加缓存写入 TTL 倍率、不做长上下文阶梯切换、不含 Batch 折扣。未收录模型单行显示 `—` 并在汇总标注未定价次数。 |

---

## 架构与工作原理

插件采用 Antigravity 原生四层 Sidecar 架构：

```text
[ 本地只读磁盘 ]
  <appData>/conversations/*.db (+ .db-wal) & conversation_summaries.db
        │  node:sqlite (readOnly: true, PRAGMA query_only = ON)
        ▼
[ 数据解析层: sidecars/token_metrics/parser.mjs ]
  WAL 文件指纹缓存 ─▶ decodeWire() 解码 Protobuf ─▶ 统计聚合 & SHA-256 ETag
        │
        ▼
[ 本地回环服务层: sidecars/token_metrics/main.mjs ]
  基于内置 sidecar_sdk 仅监听 127.0.0.1，只暴露 GET 路由：
  /  /styles.css  /app.js  /preload.js  /api/metrics  /api/health
        │
        ▼
[ 前端展示层: index.html + styles.css + app.js ]
  运行在 Antigravity 右侧辅助面板 (SIDECAR_UI_ENTRYPOINT_AUX_PANE)
  原生 SVG 平滑曲线 + 宿主主题同步 + ETag 增量轮询（可见 2s / 隐藏 30s）
```

### 资源占用与缓存机制

- **未打开面板**：后端无任何 `setInterval` 或文件监听，CPU 占用接近于 0。
- **打开面板默认只读当前对话**：仅解析当前会话对应的 1 个 `.db` 文件，不扫描历史会话。
- **按需增量解析**：每次请求先比对 `.db` 与 `.db-wal` 的 `mtimeMs + size` 指纹；文件未变直接命中内存缓存并返回 `{ unchanged: true }`。
- **极低内存占用**：内存缓存只保存每轮的数值指标与模型名，不缓存任何对话文本、思考正文或代码内容。

---

## 隐私与安全

- **100% 本地只读**：所有 SQLite 连接均以 `{ readOnly: true }` 打开并执行 `PRAGMA query_only = ON`，读取后在 `finally` 中立即关闭句柄。
- **零外部联网**：运行时代码不含任何外部 HTTP/HTTPS 请求、第三方 CDN、埋点或遥测上报。
- **零配置侵入**：不读取、不修改 `~/.gemini/config/config.json`，不修改 Antigravity 宿主二进制文件。
- **严格输入校验**：对话 ID 采用正则白名单校验（防止路径穿越），仅绑定本地回环 `127.0.0.1` 并由宿主 `sidecar_sdk` 托管鉴权。
- **无业务落盘**：插件自身不写任何磁盘文件（仅 Antigravity 宿主会在 `<appData>/sidecar_data/token-metrics/token_metrics/logs/sidecar.log` 记录启动日志）。

---

## 项目结构

```text
TokenMetrics/
├── plugin.json                        # Antigravity 插件清单
├── README.md                          # 项目说明文档
├── LICENSE                            # MIT 许可证
├── package.json                       # 开发、测试与打包脚本入口（零运行依赖）
├── assets/
│   └── logo.svg                       # 插件图标
├── sidecars/
│   └── token_metrics/
│       ├── sidecar.json               # Sidecar 清单（AUX_PANE 入口声明）
│       ├── package.json               # ESM 模块声明
│       ├── main.mjs                   # 本地回环只读 HTTP 服务
│       ├── pricing.mjs                # 纯本地静态官方 API 定价表与匹配引擎
│       ├── parser.mjs                 # 只读 SQLite + Protobuf 解码、统计聚合与费用计算
│       ├── index.html                 # 侧边栏页面骨架
│       ├── styles.css                 # 宿主主题自适应设计系统
│       └── app.js                     # 增量轮询、状态管理与 SVG 交互曲线
├── scripts/
│   ├── validate.mjs                   # 清单、语法、版本与安全不变量校验
│   ├── pack.mjs                       # 零依赖打包脚本（生成 dist/token-metrics-v*.zip）
│   └── install.mjs                    # 跨平台本地安装 / 卸载脚本
└── tests/
    └── parser.test.mjs                # 基于合成 SQLite 数据的隔离单元测试
```

---

## 开发、测试与自行打包

需本地安装 **Node.js >= 22.5.0**（无需执行 `npm install`，零依赖）：

```bash
# 1. 校验 plugin.json / sidecar.json、JS 语法及只读安全约束
npm run validate

# 2. 运行隔离单元测试（使用临时目录合成 SQLite，不读取真实对话数据）
npm test

# 3. 一次性执行校验 + 测试
npm run check

# 4. 打包可分发的离线插件压缩包（输出 dist/token-metrics-v1.4.0.zip 与 .sha256）
npm run pack

# 5. 如已安装 Antigravity CLI，也可运行官方严格校验
agy plugin validate --strict .
```

---

## License

本项目基于 [MIT License](LICENSE) 开源。
