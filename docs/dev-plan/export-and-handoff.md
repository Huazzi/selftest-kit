# 测试报告导出与缺陷交接设计

> 状态：待评审（插队独立设计，不阻塞 [00-revised-plan.md](00-revised-plan.md) 主线）。
> 目标：把“本机留档的全量报告”与“对外分享/交接的轻量产物”彻底分层，一键产出面向人的**测试总览 HTML** 与面向开发 Agent 的**极简缺陷包 `.zip`**。

---

## 1. 问题诊断与设计原则

### 1.1 为什么不直接把现有 `report-R1.md` 包一层就导出？

复盘近期真实运行（如 `261217xjku`、`261224lnhd`）暴露出旧设计的三个根本短板：

1. **缺陷没有结构化事实源**：用例结果已有 `case-results-R<n>.json`，但缺陷只靠测试 Agent 手写 Markdown，字段格式经常漂移（标点不统一、证据链接散落在不同段落、漏填关联场景或接口），导致解析、拆分和按缺陷剪枝证据都很脆弱。
2. **业务结论与内部工具噪音混写**：现有 `report-R1.md` 既要给人看，又要记“详细计时、清理 SQL 不可执行、`optimization-observations-R1.md`”等工具内部备忘，直接外发会产生大量死链和无关信息。
3. **本机工作区信息容易误导接收方**：帮同事测试他们的功能分支时，测试者本地仓库的分支往往与测试服部署分支不一致；`runId`、`round`、本地绝对路径对外部接收者既无意义又可能泄露环境信息。

### 1.2 核心设计原则

1. **事实层与视图层分离**：新增结构化的 `defects-R<n>.json` 与提测结论元数据，作为唯一事实源；本地报告、Web UI、外发总览 HTML、外发缺陷包全部从事实层确定性投影。
2. **平滑兼容历史报告**：历史轮次没有 `defects-R<n>.json` 时，通过只读兼容适配器从 `report-R<n>.md` + `case-results-R<n>.json` 自动提取，老报告开箱即导；新轮次逐步切到结构化模型。
3. **外发极简、零噪音**：
   - 测试总览 HTML：单文件离线双击即开，只放核心决策信息，待补/未覆盖默认折叠只露数字，不写“汇报人”等冗余项。
   - 缺陷交接包：无论导出全部还是勾选拆分，默认统一为 **`bugs.md` + `evidence/`** 的极简 `.zip`，剥离 `runId`、`round` 与本机无关路径。
4. **本机自修零冗余**：自己本机修 Bug 时直接让开发 Agent 读本机已有报告与证据，**不生成多余导出目录**（Web UI 仅提供一键复制指向本机报告的短 Prompt）。
5. **外发安全 Fail-Closed**：外发前对导出文本和所有证据强制执行脱敏与本机路径检查，零凭据出境，跨平台纯 Node 生成 `.zip`（不依赖系统 `zip` 命令）。

```mermaid
flowchart LR
    subgraph Source["事实层（runs/&lt;run&gt;/）"]
        S1["run.json<br/>环境 · 目标版本 · 指标"]
        S2["charter.md<br/>PRD 需求与场景"]
        S3["case-results-R&lt;n&gt;.json<br/>结构化场景与断言"]
        S4["defects-R&lt;n&gt;.json<br/>结构化缺陷档案（新增）"]
        S5["step-log + evidence/<br/>轨迹与原始证据"]
    end

    Source --> P1["本机归档与自修<br/>report-R&lt;n&gt;.md · Web UI<br/>（本机 Agent 直接读）"]
    Source --> P2["对外测试总览<br/>单文件自包含 HTML<br/>+ 群简报文本"]
    Source --> P3["对外缺陷交接包<br/>bugs.md + evidence/<br/>（支持单/多 Bug 勾选）"]
```

---

## 2. 事实层升级：结构化缺陷与结论

### 2.1 新增 `defects-R<n>.json`

与 `case-results-R<n>.json` 同目录平级，通过新命令 `selftest run bug` 写入（替代在 Markdown 里纯手工拼缺陷卡片）：

```json
{
  "schema": 1,
  "round": "R1",
  "updatedAt": "2026-12-25T10:30:00Z",
  "defects": [
    {
      "id": "BUG-01",
      "title": "反馈页刷新直接跳题，未恢复已提交答案与反馈",
      "severity": "P1",
      "status": "open",
      "side": "frontend",
      "cases": ["SC-06", "SC-19"],
      "reqs": ["REQ-07", "REQ-14", "REQ-28", "REQ-31"],
      "dimensions": ["ERR", "CONS"],
      "impact": "学生端新词学习与额外训练入口，刷新反馈页会直接跳过当前题反馈",
      "prdBasis": {
        "ref": "PRD §1.1.3(4)、§2.4.3",
        "excerpt": "答完选择题停留在正/误反馈页期间，刷新页面应恢复原题、已提交答案与对应反馈，不得自动跳至下一词"
      },
      "repro": {
        "preconditions": "学生已进入新词练习并完成第 1 题选择题提交",
        "roles": ["student_a（学生角色）"],
        "routes": ["/front/student/vocabulary/practice"],
        "apis": ["POST /vocabulary/student/task/submit"],
        "steps": [
          "使用学生角色进入新词练习页，作答一道选择题并提交",
          "停留在正确或错误反馈页，不点击“继续”",
          "直接刷新浏览器页面"
        ],
        "dataNote": "任意未完成新词任务均可稳定复现，不依赖特定历史数据"
      },
      "expected": "刷新后停留在原题反馈页，保留已选答案与正误反馈提示",
      "actual": "正误两种反馈页刷新后均直接进入下一词选择题；DB 中原题答题记录已入库，但前端恢复状态丢失",
      "acceptance": [
        "正确反馈页刷新后仍展示原题、已选答案与正确反馈，点击继续仅推进一题",
        "错误反馈页刷新及退出重进后均恢复原题反馈，不丢上下文",
        "额外训练入口同路径验证通过"
      ],
      "evidence": [
        { "label": "刷新前错误反馈截图", "path": "evidence/R1/wrong-before-refresh.png", "kind": "screenshot" },
        { "label": "刷新后跳至下一词截图", "path": "evidence/R1/wrong-after-refresh.png", "kind": "screenshot" },
        { "label": "提交答案接口请求与响应", "path": "evidence/R1/submit-answer.json", "kind": "api" }
      ],
      "codeHints": {
        "inspected": false,
        "summary": null,
        "files": []
      }
    }
  ]
}
```

**字段设计亮点**：
- **`prdBasis.excerpt`**：明确把 PRD / EXP 关键原文或要点存下来，后续导给开发 Agent 时能有效抑制“代码本来就这样，不算 Bug”的误判。
- **`repro.roles / routes / apis / dataNote`**：天然覆盖“本地源码定位 + 测试服复现参考”两种需求，且强制不含凭据。
- **`codeHints.inspected`**：与黑盒事实硬隔离；零仓库或测试他人分支未看源码时明确为 `false`，导出时自动省略“排查线索”栏，不留废话。
- **`side`（可选：`frontend | backend | fullstack | unknown`）**：方便多人协作时按端快速勾选拆分导出。
- **`acceptance` 为字符串数组**：导出到 `bugs.md` 直接变成可逐项核对的 `- [ ]` 验收清单。

### 2.2 结论元数据与内部备注分离

在 `run.json` 的当前轮次对象下增加轻量可选字段 `verdict`（通过 `selftest run verdict` 或 `report render` 写入）：

```json
"verdict": {
  "recommendation": "block",
  "headline": "存在 3 个 P1 主链路缺陷，建议修复后再提测",
  "reasons": [
    "反馈页刷新跳题导致学习上下文丢失（BUG-01）",
    "错词未按规则排入当前队尾，延迟至整轮结束（BUG-02）"
  ]
}
```

- `report render` 自动把 `verdict` 渲染进 `report-R<n>.md` 第 1 节，把 `defects-R<n>.json` 渲染进第 2 节，减少手工维护和格式漂移。
- 工具内部备忘（如清理 SQL 审核提醒、详细计时说明、工具优化观察）留在本地 `report-R<n>.md` / `details-R<n>.md`，绝不污染外发总览 HTML。

### 2.3 历史报告兼容适配器（Legacy Fallback）

当某轮不存在 `defects-R<n>.json` 或 `verdict` 时，导出层自动走只读适配：
- 从 `report-R<n>.md` 解析 `verdict` 段落时，自动剥离所有指向本地 `.md` / `.sql` / `.json` 的死链及工具内部行（如含 `cleanup`、`详细计时`、`Token`、`optimization-observations` 的句子）。
- 从 `## 2. 待处理问题` 解析缺陷卡片时，扫描**整张卡片所有段落**提取全部相对证据链接（解决证据链接写在“预期与实际”段落而被漏掉的问题），并按卡片中出现的 `SC-xx` 去 `case-results-R<n>.json` 补充对应失败断言的证据。
- 兼容适配器不修改任何历史源文件。

---

## 3. 产物一：测试总览报告（单文件 HTML + 快捷简报）

面向**组长、产品经理、协作研发**。目标是 30 秒看清“能不能提测、测了多少、有什么问题、还有什么风险”。

### 3.1 交付形态

| 形态 | 文件名 / 输出 | 适用场景 |
|---|---|---|
| **单文件自包含 HTML**（主力） | `测试总览-<需求名>.html` | 发飞书/微信/邮件，双击浏览器即开，离线可用，支持直接打印 PDF |
| **群简报纯文本**（辅助） | 剪贴板 / `--format text` | 飞书群消息快速同步，配 HTML 附件一起发 |

### 3.2 HTML 页面结构与统一视觉规范

单文件总览 HTML 与本地 Web 工作台共用 [ui-redesign.md](ui-redesign.md) 定义的统一视觉体系（矿物灰 `#F4F6F7` + 碳墨 `#11181C` + 深工业青 `#0B5D63`、严格三阶正文尺度、零嵌套卡片、连通分段筛选器），可直接打开已通过双端浏览器验收的成品样稿预览效果：[overview-export-preview.html](prototypes/overview-export-preview.html)。

页面为单栏居中编辑文档面（`max-width: 960px`，顶部 `4px` 语义色边条）：
1. **精简报头**：左侧 `ST selftest / 测试总览`，右侧 `打印 / 存 PDF`，直接以需求 `<h1>` 开篇，紧跟单行干净元信息（测试日期、测试环境、被测目标版本，无“汇报人”和本机标识）。
2. **结论与核心指标带**：左侧 `3px` 语义色条 + 提测结论与 2 句直接理由；右侧 3 格发丝线分隔的等宽统计（需求完整验证、核心场景闭环、独立产品缺陷）。R2+ 追加一行跨轮变化摘要。
3. **发现的问题**：右侧用连通分段器按严重度筛选（`全部` / `P1` / `P2` / `P3`）；每条缺陷以左侧 `3px` 严重度色条 + 上下发丝线排版，包含双栏 `PRD 预期 / 实际表现` 对比、内联缩略图灯箱、修复验收标准，以及默认折叠的源码排查线索（无则省略）。0 缺陷时呈现绿色无缺陷说明。
4. **默认折叠的两道披露栏**：
   - `另有 N 项待补验证与未覆盖（部分覆盖 X · 未执行 Y）`：默认收起，点击展开按负责人归并后的动作表。
   - `详细覆盖与业务场景明细`：默认收起，点击展开五维覆盖概览与可筛选的场景表。

### 3.3 刻意不放进总览 HTML 的内容

- ❌ “汇报人”字段
- ❌ `runId`、`round`、测试者本地工作区路径与无关分支名
- ❌ 数据库测试主键明细表、清理 SQL、步骤级耗时流水、Agent 重试/偏差记录
- ❌ 原始 API 请求/响应全文（保留在缺陷包中给开发看，不在总览页里喧宾夺主）
- ❌ 任何指向本地磁盘文件的死链

### 3.4 轻量交互与体积控制

- **内联离线交互**（约 80 行原生 JS，零 CDN / 外部依赖）：
  - 严重度快速筛选、待补验证折叠展开、场景明细折叠展开；
  - 截图灯箱（点击放大、ESC 关闭、左右键切换）；
  - `@media print` 样式：打印/另存 PDF 时自动展开缺陷区、隐藏交互按钮、避免卡片跨页截断。
- **图片体积控制**：
  - 默认仅将**缺陷卡片引用的截图**转为 Base64 内联（`--images defects`），可选 `none`（纯文字极速版，约 30–60 KB）。
  - 导出前汇总截图数量与预计 HTML 体积；若预计超过 8 MB，在 CLI 输出和 UI 弹窗中明确提示用户，可一键切换精简截图或无图模式，避免飞书发大文件卡顿。不引入 `sharp` 等需要本地编译的原生 C++ 依赖，确保 Windows/macOS 零安装门槛。

### 3.5 群简报文本示例

```text
【测试总览】学生端背单词 V2.0（2026-12-25）
结论：不建议提测（存在 3 个 P1 主链路缺陷）
覆盖：需求完整验证 14/42（通过 1 / 失败 13），部分验证 27；核心场景闭环 17/25
缺陷（共 8 个）：
- [P1] BUG-01 反馈页刷新直接跳题，未恢复已提交答案与反馈
- [P1] BUG-02 错词等到整轮结束后才重新排入认识卡
- [P1] BUG-05 首页续学入口未定位到未完成分组
- 另有 P2 缺陷 4 个、P3 缺陷 1 个（详见附件）
待补：另有 19 项场景待补/未覆盖（详情见附件折叠区）
```

---

## 4. 产物二：缺陷交接包（给开发 Agent 的极简 `.zip`）

面向**接收缺陷并交由开发 Agent（如 Codex / Claude Code）定位、修复与验证的研发同事**。

### 4.1 极致简洁的包结构（全部导出与拆分导出统一）

无论是导出全部缺陷，还是只勾选导出 1 个或某几个缺陷（例如把前端 Bug 拆给前端同事），**动态组装进同一个极简结构**：

```text
缺陷包-学生端背单词V2.0.zip          # 全部导出；单 Bug 拆分时命名如：BUG-01-反馈页刷新跳题.zip
├── bugs.md                         # 动态包含所选 Bug + 顶部开发 Agent 处理指引
└── evidence/                       # 仅包含所选 Bug 关联的最小证据文件
    ├── wrong-before-refresh.png
    ├── wrong-after-refresh.png
    ├── submit-answer.json
    └── db-queue-snapshot.json
```

**为什么不用按 `bugs/BUG-01/` 嵌套建目录？**
- 1～8 个 Bug 的常规场景下，单份 `bugs.md` + 扁平 `evidence/` 是开发 Agent 读取最顺滑的结构（一次读完入口文档，按需精准 `read_file` 对应 JSON/截图，路径短、目录浅）。
- 同一轮次内的证据文件名通常天然唯一；仅当跨目录来源发生极少数文件名碰撞时，导出器自动为冲突文件加 `<bugId>-` 前缀（如 `BUG-02-response.json`）并同步更新 `bugs.md` 里的相对链接。
- 仅在用户显式指定 `--layout split`（例如一次导出十几个缺陷需要按目录分发给多人）时，才按 `BUG-01/bug.md + BUG-01/evidence/` 分目录输出。
- **不放 `runId`、`round`、`manifest.json` 等本机内部信息**，把 Bug 本身说透即可。

### 4.2 `bugs.md` 模板（专为开发 Agent 设计）

```markdown
# 缺陷交接：学生端背单词 V2.0

> **给开发 Agent 的处理指引**
> 1. 本文档中的缺陷均经过测试环境黑盒实测确认；**预期依据以各缺陷列出的 PRD / 业务预期为准，请勿因现有代码逻辑而反向否定产品预期**。
> 2. 建议优先阅读 `evidence/` 中的结构化 JSON（脱敏 API 请求/响应、DB 快照），再按需查看截图，在当前代码仓库中独立定位根因与影响面。
> 3. “初步排查线索”仅供参考（可能随代码变更偏移），请以当前分支源码为准。
> 4. 优先在本地修复并补充单元测试/本地验证；如需在测试服复现，可参考下方“测试服复现信息”（测试凭据请使用你自己的账号）。修完后请逐条核对“修复验收标准”。

## 测试环境与版本参考
- **测试日期**：2026-12-25
- **前端地址**：`https://test-xzt.cxlowcode.com`
- **接口基址**：`https://test-xzt.cxlowcode.com/api/precision/v1`
- **被测目标版本**：`frontend:feature_english_write; backend:codex/vocabulary-source-import`

## 缺陷清单
| 编号 | 严重度 | 归属端 | 标题 | 涉及接口 / 入口 | 证据 |
| --- | --- | --- | --- | --- | --- |
| BUG-01 | P1 | 前端 | 反馈页刷新直接跳题，未恢复已提交答案与反馈 | `/front/student/vocabulary/practice` · `POST /vocabulary/student/task/submit` | 3 项 |

---

## [BUG-01] 反馈页刷新直接跳题，未恢复已提交答案与反馈

- **严重度**：P1（高） ｜ **涉及端**：前端
- **影响范围**：学生端新词学习与额外训练入口

### 1. 预期依据（PRD / 业务预期）
- **来源**：PRD §1.1.3(4)、§2.4.3（对应需求点 `REQ-07`、`REQ-14`）
- **原文要点**：答完选择题停留在正/误反馈页期间，刷新页面应恢复原题、已提交答案与对应反馈，不得自动跳至下一词。

### 2. 复现信息
- **前置条件**：学生已进入新词练习并完成第 1 题选择题提交（任意未完成新词任务均可复现）
- **测试角色**：`student_a`（学生角色，凭据自备）
- **测试服入口与关键接口**：
  - 页面路由：`/front/student/vocabulary/practice`
  - 关键接口：`POST /vocabulary/student/task/submit`（完整脱敏请求与响应见 `evidence/submit-answer.json`）
- **最小复现步骤**：
  1. 使用学生角色进入新词练习页，作答一道选择题并提交；
  2. 停留在正确或错误反馈页，不点击“继续”；
  3. 直接刷新浏览器页面。

### 3. 已核实黑盒事实
- **预期**：刷新后停留在原题反馈页，保留已选答案与正误反馈提示。
- **实际**：正误两种反馈页刷新后均直接进入下一词选择题；DB 中原题答题记录已入库，但页面恢复状态丢失。

### 4. 证据链
- `[API 请求响应]` [提交答案接口请求与响应](evidence/submit-answer.json)
- `[截图]` [刷新前错误反馈截图](evidence/wrong-before-refresh.png)
- `[截图]` [刷新后跳至下一词截图](evidence/wrong-after-refresh.png)

<details>
<summary>关键请求轨迹摘要（自动提取自测试记录，共 4 步）</summary>

1. `UI open` `/front/student/vocabulary/practice` → 页面就绪
2. `API POST` `/vocabulary/student/task/submit` → HTTP 200（`taskStatus=1, completedCount=1`）
3. `UI reload` 当前页
4. `API GET` `/vocabulary/student/task/current` → HTTP 200（返回下一词 `questionId=116`）

</details>

### 5. 修复验收标准
- [ ] 正确反馈页刷新后仍展示原题、已选答案与正确反馈，点击继续仅推进一题
- [ ] 错误反馈页刷新及退出重进后均恢复原题反馈，不丢上下文
- [ ] 额外训练入口同路径验证通过
```

*(注：若测试时查看过源码并填写了 `codeHints`，自动追加 `### 6. 初步排查线索（仅供参考，请以当前分支源码核实）`；若未看源码则整节省略；仅导出单个 Bug 时自动省略顶部的“缺陷清单”汇总表。)*

### 4.3 精准证据剪枝（Evidence Pruning）

为了防止把一轮上百个无关文件打包进去污染开发 Agent 上下文，采用**三步确定性追踪**：

1. **显式证据**：收集每个选中缺陷自身引用的全部证据文件（结构化 `defects-R<n>.json` 的 `evidence`，或兼容模式下该缺陷卡片全部段落中的相对链接）。
2. **失败断言补全**：根据缺陷关联的 `cases`（如 `SC-06`），从 `case-results-R<n>.json` 拉取该场景中 `status === "fail"` 断言绑定的证据文件并去重合并。
3. **关键轨迹摘要（可选内联）**：从 `step-log-R<n>.jsonl` 筛选关联 `case` 的关键 API / 导航步骤（限 15 条以内、已脱敏），以折叠块内联进 `bugs.md`，不新增多余文件。
4. **导出前人工确认**：CLI 支持 `--dry-run` 预览打包清单；Web UI 弹窗展示即将打入的证据文件与来源标签，支持手动取消勾选或额外补勾某份证据文件。

### 4.4 本机自修零冗余支持

- 自己在本机用开发 Agent 修 Bug 时，**不生成任何额外导出目录**。
- Web UI 在每张缺陷卡片（及缺陷区顶部）提供一个极轻的 **「复制本机修复 Prompt」** 按钮：只复制一段 5～6 行的纯文本指令（指向本机已有的 `report-R<n>.md` 路径与对应 `BUG-xx` 编号及证据目录），粘贴到另一个 Codex 窗口直接开修。

---

## 5. 安全门禁与跨平台打包

外发产物离开本机后不可撤回，因此导出阶段执行**比本地归档更严格的 Fail-Closed 门禁**：

| 检查项 | 行为 |
|---|---|
| **敏感凭证扫描** | 对最终生成的 `bugs.md` / `overview.html` 及所有即将打包的文本证据文件（`.json/.txt/.md/.sql/.log/.jsonl`）执行 `sanitizer` 全规则扫描（Bearer/JWT、DSN 密码、私钥、Cookie、敏感字段 11 位手机号）。任一命中直接**阻断导出**，返回精确文件与行号 |
| **禁出目录隔离** | 硬拦截任何指向 `auth/`、`dbhub.toml`、`.env*`、`.vars/` 或 `runDir` 之外（路径穿越 / 符号链接逃逸）的文件引用 |
| **本机隐私路径清洗** | 自动检测导出文本中是否出现 `/Users/<name>/...`、`C:\Users\<name>\...`、worktree 绝对路径；HTML 和 `bugs.md` 中自动剥离为相对路径或提示修正 |
| **图片目检提醒** | 文本扫描无法识别截图内的文字；导出结果（CLI 输出与 UI 弹窗）明确列出包含的截图数量与文件名，提示外发前快速目检 |
| **跨平台 `.zip` 打包** | 使用纯 TypeScript + Node 内置 `node:zlib`（DEFLATE + CRC32 + UTF-8 Bit 11 标志位）实现标准 Zip Writer，**零新增第三方依赖**，不调用系统 `zip` 命令，Windows / macOS / Linux 中文文件名均无乱码 |

---

## 6. CLI 与 Web UI 交互设计（同源实现）

核心导出逻辑收口在 `src/core/`，CLI 与 Web UI 共用同一套引擎：

### 6.1 新增 CLI 命令

```bash
# 1. 结构化缺陷录入/更新（阶段 4 测试 Agent 使用，支持 --file 或字段参数）
selftest run bug --run <id> --round R1 --id BUG-01 --severity P1 --title "..." ...
selftest run bug list --run <id> --round R1 --json

# 2. 导出测试总览（单文件 HTML 或群简报文本）
selftest export overview --run <id> --round R1 [--format html|text] [--images defects|none] [--out <path>] [--dry-run]

# 3. 导出缺陷交接包（全部或按编号拆分）
selftest export bugs --run <id> --round R1 [--bugs BUG-01,BUG-02] [--layout flat|split] [--out <path>] [--dry-run]
```

默认输出路径（未指定 `--out` 时）：写入 `<runDir>/exports/`（仍在 `.gitignore` 保护的 `selftest/` 工作区内，不污染业务代码仓库）。

### 6.2 Web UI「报告与证据」页接入

整体视觉与布局统一遵循 [ui-redesign.md](ui-redesign.md)（可打开交互样稿 [workbench-preview.html](prototypes/workbench-preview.html) 体验完整流程）。在报头操作区提供唯一主按钮 **「导出 / 分享」**，点击打开居中模态框，顶部用 50/50 连通分段器切换两种产物：

1. **测试总览 HTML（给人看）**：
   - 预览输出文件名、内容范围摘要与预计体积；
   - 截图策略连通分段器：`仅含缺陷截图（推荐）` | `纯文字无图版`；
   - 展示文本脱敏通过状态与截图目检提醒；
   - 底部操作：次要按钮 **「复制群简报」** + 唯一主 CTA **「下载总览 HTML」**。
2. **缺陷交接包 `.zip`（给开发 Agent）**：
   - 快捷勾选分段器（`全部` | `仅前端` | `仅后端` | `仅 P1`）+ 缺陷多选清单；
   - 实时预览包名、精准剪枝计数（打包几份 / 过滤几份无关证据）与外发安全门禁状态；
   - 底部唯一主 CTA **「下载缺陷包 (.zip)」**；
   - 同时在每条缺陷标题右侧保留轻量的 **「复制本机修复 Prompt」**（纯剪贴板，不写多余文件）。

对应后端接口（`src/ui-server/server.ts`）：
- `GET  /api/runs/:runId/rounds/:round/export/preview`（返回可导缺陷列表、证据闭包、脱敏检查结果与预计体积）
- `POST /api/runs/:runId/rounds/:round/export/overview`（返回 `text/html` 下载或 `text/plain` 简报）
- `POST /api/runs/:runId/rounds/:round/export/bugs`（接收 `{ bugIds, layout, extraEvidence }`，校验安全门禁后返回 `application/zip` 二进制流）

---

## 7. 代码落点与分批实施计划

### 7.1 模块规划

| 文件 | 职责 |
|---|---|
| `src/core/defect-store.ts`（新增） | `defects-R<n>.json` Zod Schema、读写与合并、旧报告只读兼容适配器 |
| `src/core/export-overview.ts`（新增） | 测试总览数据投影、单文件自包含 HTML 渲染器（含内联 CSS/JS/打印样式/灯箱）、群简报生成器 |
| `src/core/export-bugs.ts`（新增） | 缺陷剪枝与证据闭包追踪、`bugs.md` 渲染器、轨迹摘要提取、本机修复 Prompt 生成 |
| `src/core/zip-writer.ts`（新增） | 基于 `node:zlib` 的零依赖 UTF-8 标准 `.zip` 打包器 |
| `src/commands/export.ts`（新增） | `selftest export overview` / `bugs` 命令入口与二次脱敏/路径安全门禁 |
| `src/commands/report.ts` & `src/cli.ts` | 新增 `selftest run bug`、`selftest export`；`report render` 优先渲染 `defects-R<n>.json` |
| `src/ui-server/server.ts` & `ui/src/components/ExportModal.vue` | 导出预览/下载接口与 Web UI 导出弹窗 |
| `skills/selftest/stages/04-report.md` | 引导阶段 4 优先通过 `selftest run bug` 录入结构化缺陷 |

### 7.2 分批落地节奏

| 批次 | 范围 | 产出与体验 |
|---|---|---|
| **Batch E1（核心导出 + CLI）** | `defect-store`（含旧报告兼容）+ `zip-writer` + `export-overview` + `export-bugs` + `selftest run bug` / `export` 命令 + 单元测试 | 命令行立刻能对现有历史报告和后续新报告导出 HTML 总览、群简报与缺陷 `.zip` |
| **Batch E2（Web UI 一键导出）** | `server.ts` 导出接口 + `ExportModal.vue` 弹窗 + 缺陷卡「复制本机修复 Prompt」 + Skill 文档更新 | 工作台界面可视化勾选 Bug、预览证据与脱敏状态、一键下载分享 |
| **Batch E3（后续按需扩展，暂缓）** | 可选 `--with-handoff-meta`（写入轻量 `.selftest-handoff.json` 携带复测映射，衔接“开发 Agent 修复回执 → `selftest` R2 精准复测”闭环） | 保持默认外发包零噪音，等跨 Agent 闭环成熟后再开启 |

---

## 8. 验收标准

| 编号 | 场景与输入 | 预期结果 |
|---|---|---|
| X01 | 对新轮次用 `selftest run bug` 录入 2 个缺陷并导出总览 HTML | 生成单文件 HTML，断网双击可开；无“汇报人”、无 `runId`/`round`、无死链；截图可点击放大；待补验证默认折叠仅显汇总数 |
| X02 | 对已有历史报告（如 `261217xjku`、`261224lnhd`，无 `defects-R1.json`）直接执行导出 | 兼容适配器正常提取全部缺陷、分散在多段的证据链接及结论，剔除内部工具死链与清理备忘 |
| X03 | 全部导出与按单个 Bug（`--bugs BUG-01`）拆分导出缺陷包 | 均产出极简 `bugs.md + evidence/` `.zip`；单 Bug 包只含 BUG-01 正文与最小证据闭包，不含其他 Bug 或通过用例的噪音文件 |
| X04 | 解压 `.zip` 验证内容与跨平台兼容 | macOS 与 Windows 解压中文文件名均无乱码；`bugs.md` 中所有 `evidence/...` 相对链接 100% 指向包内真实文件；包含目标环境/角色别名/关键接口路径，不含任何凭据或本机无关分支 |
| X05 | 证据 JSON 注入模拟 Bearer Token / 敏感手机号 / 绝对路径 `/Users/alice/...` | 凭据泄漏硬阻断导出并报出文件与行号；本机绝对路径被清洗拦截；包含 PNG 截图时明确输出截图数与人工目检提醒 |
| X06 | 0 缺陷轮次导出总览 HTML 与尝试导出缺陷包 | 总览 HTML 展示绿色“本轮未发现产品缺陷”卡片；`export bugs` 明确返回无活跃缺陷提示，不生成空垃圾包 |
| X07 | `evidence/` 下存在不同子目录同名文件被同时选中 | 导出器自动加 `<bugId>-` 前缀去重并同步改写 `bugs.md` 链接，不发生覆盖 |
| X08 | 本机自修场景点击「复制本机修复 Prompt」 | 仅写入剪贴板，磁盘不新增任何多余目录或临时文件 |
