# selftest-kit

面向 **Web 产品功能与业务逻辑**的提测前 AI 本地自测工具包（主力适配 **Codex**，原生支持**零仓库纯黑盒**、单仓库与前后端分离双仓库）。

核心定位：**产品黑盒优先（PRD-First）**
- **测试设计与判定以 PRD / 已确认预期为准**，围绕 **5 大产品维度（`FUNC / RULE / ERR / VIEW / CONS`）** 与 **PRD 需求点（`REQ-01..REQ-N`）** 建立可追溯清单，并通过 `selftest charter lint` 机械门禁防源码倒推预期。
- **可选源码排查线索**：发现黑盒缺陷后，若配置了本地仓库，允许 Agent 附带源码排查线索加速研发定位；零仓库模式仅需 PRD + 测试服地址即可开测（非常适合回归已有/旧功能）。
- **已有单测默认不进入主流程**（`backend.run_unit_tests: false`），保留只读数据库对账、写操作账本与 `cleanup-R<n>.sql` 自动生成。

[P1b 本机项目资产](dev-plan/p1b-pilot.md) 支持离线装配、按需检索和跨轮复用。默认关闭，既有项目无需迁移。P1b.2 增加[角色映射、只读预览与就绪检查](skills/selftest/stages/00b-bootstrap.md)及[动作证据和异步等待](skills/selftest/stages/03-ui.md)。

核心组成：
- **Codex Skill（`skills/selftest/`）**：固化阶段 0–5 标准工作流、人工双闸门与安全红线。
- **确定性 TypeScript CLI（`selftest`）**：把 `runId` 防碰撞、PRD 指纹追踪、清单黑盒门禁（`charter lint`）、单/双/零仓库分析、预期失效匹配（`invalidate_on.prd_sources` / `paths`）、`run.json` 原子登记、子表优先的 `WHERE id IN (...)` 清理 SQL 生成、脱敏扫描和多驱动横向对比固化为确定性脚本。
- **可插拔三浏览器驱动**：内置 `agent-browser`（默认）、`playwright-mcp`（默认 `--headless --isolated` 防弹窗抢焦点）与 `ego-browser`（直接委托本机 ego lite 官方 Skill，随版本自动同步）。

## 1. 安装与本地链接（本机一次完成）

要求：Node.js 20+ LTS。

```bash
cd selftest-kit
npm install
npm run build
npm link

# 全局安装 Codex Skill 到 ~/.agents/skills/selftest/（所有项目通用）
selftest install-skill --global

# 一键体检本机工具链（不依赖具体项目 config.yaml）
selftest doctor
```

> **关于 DBHub（推荐用户级一次配好）**：
> 团队研发通常会在用户目录下预先配好 `dbhub.toml`（例如 `~/.config/dbhub/dbhub.toml`）并在 `~/.codex/config.toml` 注册好 `[mcp_servers.dbhub]`，接入任何业务仓库时**无需重复填写连接串**。
> 若尚未配置，也不必提前折腾——只有在某个测试任务真的需要连库且加载失败时，再按提示运行 `selftest mcp render --db` 参考配置即可。

## 2. 业务项目接入

### 场景 A：前后端分离双仓库（Spring Boot + Vue，推荐）

在两个业务仓库的**共同父目录**下初始化（零侵入两个业务仓库，一份清单统筹全栈自测）：

```text
my-system/                          # ← 在此执行 selftest init 并启动 Codex
├─ backend-springboot/              # Spring Boot 仓库（阶段 5 按需沉淀 JUnit5 到 src/test/java）
├─ frontend-vue/                    # Vue 仓库（零侵入）
└─ selftest/                        # 所有测试资产内聚于此
   ├─ config.yaml
   ├─ auth/
   ├─ expectations/
   ├─ e2e/                          # 阶段 5 按需沉淀的 Playwright .spec.ts 默认落点
   └─ runs/<runId>-<slug>/
```

```bash
cd ~/Projects/my-system
selftest init --backend-repo ./backend-springboot --frontend-repo ./frontend-vue
```

### 场景 B：单仓库（或仅测单端）

在目标仓库根目录执行：

```bash
selftest init
```

自动创建 `selftest/` 并写入 `.git/info/exclude`（不改团队共享 `.gitignore`）。

### 场景 C：零仓库纯黑盒（仅 PRD + 测试服地址，适合测试已有/旧功能）

在任意普通文件夹（无需 Git、无需拉取源码、无需安装 JDK/Maven）下执行：

```bash
mkdir my-legacy-feature-test && cd my-legacy-feature-test
selftest init --blackbox
```

会显式写入 `project.repo_mode: none`，只需填写测试服 URL、登录态与 PRD，即可直接让 Codex 按产品黑盒跑完整轮自测（且依然支持只读 DB 对账与清理 SQL 生成）。

### 编辑 `selftest/config.yaml`

只需按需改几项：
- **仓库模式（`project.repo_mode`）**：显式声明 `none`（零仓库黑盒）/ `single`（单仓库）/ `multi`（前后端双仓库）。注意：`repo_mode: none` 时不可同时配置 `project.repos`。
- **必填**：`env.frontend_base_url`、`env.api_base_url`（以及可选的 `env.health_check_url`）
- **按需（查库）**：`database.enabled: true`，并推荐填写 `database.source_id` 锁定用户级 `dbhub.toml` 里的测试库（防多库选错/误连生产）
- **按需（UI，默认开启）**：`browser.enabled: true`，设置 `driver`（`agent-browser` / `playwright-mcp` / `ego-browser`）、角色登录态及 `e2e_output_dir`（默认 `./selftest/e2e`）。
  - 使用 `playwright-mcp` 时，运行 `selftest mcp render --playwright` 默认已加上 `--headless --isolated`，不会弹窗抢焦点（临时看画面可传 `--headed`）。
  - 使用 `ego-browser` 时，只需配置 `browser.ego.profile_id`（或在启动测试 prompt 中告知 Agent 要用的 Profile，由 Agent 调 `selftest config set-ego-profile` 写入）即可开测；执行前会自动调用本机 `ego-browser skill` 对齐最新版本。
- **已有单测（升级说明）**：从产品黑盒重构版起，`backend.run_unit_tests` **默认改为 `false`**。旧配置中即使填写了 `backend.test_cmd`，默认也不会在自测中自动运行单测（预检仅给出非阻断提示 `build.unit_tests_skipped`）；如需在自测中顺带跑已有单测，请显式设置 `backend.run_unit_tests: true`。

> 建议：可按需把 `templates/codex/AGENTS-selftest.md.tmpl` 的精简规则贴入仓库或父目录的 `AGENTS.md`。

## 3. 在独立 Codex 会话中开测

在配置好 `selftest/` 的目录（双仓库即共同父目录）另开一个干净的 Codex 会话（不带编码历史），贴入需求要点并唤起 `selftest` Skill（可参考 `templates/codex/qa-selftest-prompt.md`）：

1. Codex 预检环境，按 PRD 生成 `charter.md`，检查已确认预期，按需在初稿后分析代码影响范围。清单校验通过后**暂停在人工闸门 1**。
2. 你确认清单版本后，Codex 按计划测试、取证、登记写入并对账，生成主报告 `report-R1.md`、执行明细 `details-R1.md` 与清理脚本 `cleanup-R1.sql`。通过 `evidence verify --require-actions` 后**暂停在人工闸门 2**。
3. 你审阅报告。采纳预期、清理和外发分别授权。需清理时，先确认 `plan.blocked=false` 并核对行数，再手工执行 `cleanup-R1.sql` 并运行 `selftest cleanup mark-cleaned --run <runId> --round R1`。

> 阶段 0–4 **绝不修改业务仓库代码**；只有阶段 5 经你明确同意，才会把极少数高频核心链路沉淀到 `backend.test_output_dir`（JUnit5）或 `browser.e2e_output_dir`（默认 `./selftest/e2e`）。

**共享环境先查冲突。** `preflight --roles teacher,student` 会检查同工作区、同环境近 120 分钟内有活动且未结束的轮次。已建轮时加 `--run <id>` 排除自身。开测的 `run log-step --activity --action start` 和 `run resume` 也支持 `--roles`，建议传本次实际使用的角色。查到冲突后先错峰或隔离账号和数据。独立浏览器会话仍可能共享学科偏好、批阅位置与列表。

同一账号有不同角色名时，在相应 `browser.roles.<角色>` 下配置相同的 `account_alias`。共享班级等数据时设置 `data_scopes: [group-a]`。只用去标识代号。预检还会比对角色名、登录态路径和适用的浏览器 Profile。告警仅供排查，无法锁定资源或发现其他工作区的测试。

**清理前检查 `plan.blocked`。** 账本 `parent` 与 `database.cleanup_table_order` 都按子表先删处理。存在循环依赖或未核销例外时，整份 SQL 只含注释。旧脚本含循环依赖警告时也请停用，核对实际依赖并重新生成。

### 执行预算与补测建议

默认从确认清单到核证交付，小需求目标 15 分钟，跨角色或多状态需求目标 30 分钟，尽量不超过 50 分钟。预检、规划、人工确认时间另外报告。目标是计划值，CLI 提示进度，不强杀在途写入。指定全量时仍按指定范围执行。

- 清单保留全部 REQ，场景编号须全表唯一。先问「没测这项是否足以保留提测条件？」主流程、高风险代表路径与用户点名项列为核心。全量时纳入约定范围内所有预期明确的项目。关键前提或所需角色不同且能独立执行时拆场景，复用操作与材料。等价变体可列为条件探索。未定的必要口径须在闸门 1 澄清或由用户明确缩小范围。
- 按组估算准备、操作、取证和登记时间。缺样本或超预算时保留必要路径，说明依赖或分段。状态变化需要受控前后态时按授权新建并登记，查看类断言可复用已核实的样例。确认后改变必测范围须重新确认。
- 确认后执行一次 `selftest run log-step --run <id> --round R1 --activity --action start --target-min 30`。`run pace` 只读查看预算和优先验证的核心分支。有效时间达到目标的 50% 时聚焦核心，85% 时转入收尾。实际续测时用 `run resume` 开启独立计时段，段间等待单列。
- 两个命令默认提示未完成的核心验证和指定复测。已明确受活动缺陷阻断的分支随缺陷复测，同场景的独立缺口仍单列。加 `--all` 查看可选探索、暂缓或待确认项、已有结果、REQ 统计及证据诊断。`--json` 始终保留完整明细。
- 墙钟时长 `rawElapsedSec` 扣除重叠去重后的 `externalWaitSec`（等待人工/外部支持）得到有效执行时间 `elapsedSec`；`run metrics --from-log` 统计各阶段命令耗时与 `timeline` 日志覆盖。
- [DBHub 恢复](skills/selftest/stages/02-api-db.md)使用 `run log-step --activity` 记录 db-down、db-probe、db-ready。Agent 在指定测试源限次复验并对账，CLI 持续显示下一步，不重发业务写入。
- 场景矩阵保留**通过、失败、部分覆盖、阻塞、未执行、待确认**六态，预期来源单列 `PRD` 或 `EXP-xxx`。未执行的可选探索无需建空断言。只有观察、尚未作判断时，可在执行明细的 `ui-view` 或 `api-db` 人工保留区写一句话，不计通过或已验证 REQ。发现违反明确预期的行为要记失败并建卡。

### 断言对应的需求点

场景清单列计划范围，每条断言只绑定该结果能直接验证的要求。例如缺少日期不影响打卡天数和实播结果。判定前先核对样本能否触发预期条件。多条断言绑定同一需求或一条断言同时验证多项要求时可以用 `--req`。多个目标与多个需求一起新增或改变绑定时，改用逐条声明。下面是已有复合场景的录入示例，新清单中独立的前提可分开安排。先预览，核对后去掉 `--dry-run` 保存。

```sh
selftest run case --run "$RUN_ID" --round R1 --id SC-25 \
  --bind '显示北京时间=REQ-19' --bind '最近七日打卡=REQ-28' \
  --bind '手动发音实播=REQ-22' --dry-run --json
```

判定时用 `--check '@A01=pass'` 等稳定编号，省略 `--req`。已有绑定不能靠简写扩宽。更正用 `--bind '@A01=REQ-19'` 并附 `--binding-reason`，清空用 `--bind '@A01=-'`。已判定后补绑也需要理由。手工传入 `--passed-reqs`、`--failed-reqs` 或 `--partial-reqs` 时整组替换场景标注，不能把已证实失败标为通过。

录入回执、进度与核证中的 `reqCoverage.warnings` 会提示失败断言超出关联缺陷范围的需求编号。请核对原始观察和缺陷依据，工具保留已有判断。明细中「有明确结论的需求点」包括通过和已证实失败，分母是清单全部需求点。断言闭环率只统计已登记的断言，附件用例的覆盖比例需要逐条映射后另算。

### 断言证据与补采

在执行前用 `run case` 声明关键断言的最低材料。下面假设同一轮的新场景中，执行者已按预期核对响应内容与页面。实际录入时以首次返回的 `item.checks[].id` 为准。

```sh
selftest run case --run "$RUN_ID" --round R1 --id SC-01 --req REQ-01 \
  --plan '响应包含目标任务;页面与响应一致' \
  --require-evidence '响应包含目标任务=array:data.list' \
  --require-evidence '页面与响应一致=array:data.list,page' --json
selftest run case --run "$RUN_ID" --round R1 --id SC-01 \
  --check '@A01=pass' --check '@A02=pass' \
  --evidence '响应=evidence/R1/tasks.json' --evidence '页面=evidence/R1/tasks.png' --json
```

| 要求 | CLI 检查的材料 |
| --- | --- |
| `http` | 有效 HTTP 状态码，适用于 204。执行者核对具体值 |
| `json:data.id` | 响应正文中存在指定字段。用点分隔路径，数组下标从 0 开始，`$` 表示根 |
| `array:data.list` | 指定位置是数组。空数组是有效观察，业务判定由执行者给出 |
| `page` | 至少一份本轮 PNG、JPEG、WebP 截图或非空 TXT、HTML、MD 页面快照。可同时关联多份 |
| `page:标签` | 标签必须唯一。与裸 `page` 并列时，另需至少一份未被精确标签占用的页面材料，规则顺序不限 |
| `db:标签` | 本轮独立对账 JSON 对象或数组。执行者核实数据来源、业务主键和实际值 |
| `role:student,path:/tasks/42` | 与 `http`、`json` 或 `array` 合用，精确匹配归档角色和请求路径。路径不含查询串，匿名 API 请求无法证明角色 |
| `request:1.4,action:<动作ID>` | 与响应要求合用。请求编号来自浏览器归档，动作编号取自 `entry.archive.actionId`。指定动作时只接受该步骤匹配的新请求 |
| `page:after@teacher` | 核对本轮同名截图步骤的角色。与 `action` 合用时，`before` 和 `after` 还核对截图与动作的先后顺序 |

例如学生提交后，教师查看统计。先声明已知要求，拿到本次操作回执后补充动作编号。下面假设已核对业务结果，`NETWORK_FILE` 是回执中的 `proofs[].file`，截图由本轮教师的 `agent-browser` 步骤保存。

```sh
selftest run case --run "$RUN_ID" --round R1 --id SC-08 --check '@A02=pass' \
  --require-evidence "@A02=http,role:student,action:$ACTION_ID,page:before@teacher,page:after@teacher,db:落库" \
  --evidence "提交=evidence/R1/$NETWORK_FILE" --evidence 'before=zero.png' \
  --evidence 'after=one.png' --evidence '落库=readback.json'
```

每条显式引用都要可读、非空且属于本轮。另一份有效材料不能抵消坏引用，跨轮或通过符号链接越界也会被拒绝。同一文件不能充当前后两份材料。多份页面本身不能证明先后、角色或分页完整。必要前提确实受阻时记 `blocked`，核查已绑定的前置材料，尚未发生的目标动作免交材料。解除阻塞后再绑定实际验证证据。

每个 `--require-evidence` 设置一条断言的完整要求，逗号表示同时满足。用 `--rename-check '@A01=新的表述'` 润色，语义改变时另建断言。同次命令的全部 `--evidence` 只绑定到显式列出的 `--check`。材料不同时分开录入，补证时带齐这条断言的当前材料，旧文件保留在场景索引。改判为通过或失败也要明确提供证据。旧断言无编号时保留场景证据并标注“未精确绑定”。

省略 `--require-evidence` 会保留已有要求。首次判定前可自由调整。断言一旦记过 `pass` 或 `fail`，即使核证未通过或已改回 `pending`，删除、替换规则或改证据标签都要用 `--binding-reason` 说明原因。默认规则 `file` 还会核查响应正文，已判定后首次改用显式要求也要说明原因。只改文案、换序或保留全部显式规则并追加要求，均免填理由。

例如，已登记的 SC-09 / A01 使用默认规则，核实删除接口按约定只返回 204 后，可先预演更正。确认无误后去掉 `--dry-run` 保存。涉及验收范围变化时，先重新确认清单。

```sh
selftest run case --run "$RUN_ID" --round R1 --id SC-09 \
  --require-evidence '@A01=http' --binding-reason '删除接口按约定返回 204，无响应正文' --dry-run
```

首次判定后，`checks[].everDecided` 保持为 `true`。更正按断言编号写入 `requirementHistory`，包含时间、前后要求和理由。REQ 重绑另用 `--bind` 或 `--rebind` 配合 `--binding-reason` 单独提交，写入 `bindingHistory`。预演不写盘，汇总仍按已保存结果显示。保存后按现有材料重新核查，理由不能替代证据。

`run case` 的 `item` 保留原始录入，保存后的 `effectiveStatus` 展示核查结果。通过 `run pace`、`run resume` 或 `evidence verify` 的 `--json` 查看 `assertionCoverage`。其中 `observations` 记录逐项观察，`supplements` 列出缺失或失效的材料，`reviews` 列出契约、字段或请求归属疑点。缺正文时先按请求编号找原始证据，禁止自动重放写操作。

### 核心验证受阻与续测

必要前提确实受阻用 `blocked`，预算内未做、操作未完成、尚未取得可听结果用 `pending`。一旦确认实测违反明确要求就记失败。同场景共因只填一次 `--reason` 和 `--next`，`--owner` 和 `--done` 可选。用 `--for-check` 给已有断言单独归因。下例中已有缺陷阻断详情，另一分支缺账号，第三项尚未执行。

```sh
selftest run case --run "$RUN_ID" --round R1 --id SC-07 \
  --check '@A02=blocked' --for-check @A02 --blocked-by BUG-01
selftest run case --run "$RUN_ID" --round R1 --id SC-07 \
  --check '@A03=blocked' --for-check @A03 --reason '缺教师账号' --next '补齐账号后核对筛选'
selftest run case --run "$RUN_ID" --round R1 --id SC-07 \
  --check '@A04=pending' --for-check @A04 --reason '已到收尾时间' --next '下一段验证学生列表翻页'
```

指定 `--for-check` 时至多附带一个匹配的 `--check`。仅在因果已确认时给 `blocked` 断言指定本轮活动缺陷。`--blocked-by` 与独立原因、下一步互斥，可分次替换。体验建议不能用作阻塞原因。缺陷关闭或改为建议后，未验证分支恢复独立续测。

- A02 随 BUG-01 复测，卡片列出受影响分支。卡片关闭或关联失效后，未复测项带原缺陷号回到可续测队列。
- A03 进入主报告「核心验证受阻」。只合并原因和解除方式均非空且相同的客观受阻项，保留关联用例、未验证行为、原因和下一步。表为空时省略整节。
- A04 仅在执行明细和测试工具中跟进。明细「1.2 核心验证跟进」按原编号列出必要缺口，随卡项链接回问题区。

用 `run pace --json` 核对全部 `coreGaps`。其中独立缺口 `decision.coreRisks` 包含客观受阻 `blockedRisks` 和待续测 `pendingRisks`，其余随 `activeDefects[].blockedBranches` 复测。三类都影响核心是否验证完成。预览 `evidence verify --group-actions --json` 时，`groupedActions.before` 和 `after` 分别是合并前的受阻分支数及合并后的表格行数，`pending` 逐条列出独立待续测分支。

### 研发先看什么

主报告保留提测建议、一句判定依据和已验证范围。工作台、群简报、HTML 及测试 Agent 回复沿用同一轮的 `decision.businessReason`。具体缺陷和复现入口放在问题区。摘要不点名某个 BUG，也不附加续测数字或提示。已验证范围最多举三个有证据的核心行为，缺少可靠通过记录时省略。

| 提测建议 | 判定依据示例 |
| --- | --- |
| 不建议提测 | 本轮发现 5 个待修复缺陷，其中 P2 3 个、P3 2 个。 |
| 有条件提测 | 本轮未发现产品缺陷，仍有 2 项核心场景验证受阻。 |
| 建议提测 | 本轮核心场景均已验证，未发现产品缺陷。 |

受阻数量取合并后的受阻表行数，工作台 `coreRiskCount` 和导出 `pendingCount` 同此口径。仅有必要验证未完成时可写「本轮未发现产品缺陷，核心验证尚未完成。」已修复并复测通过、缺卡或人工条件等情形沿用[实际判定依据](dev-plan/p1b-7-test-quality.md#12-三档判定依据)。

完整 REQ 追溯、六态统计、断言核查、数据库账本和历史缺陷放在执行明细。命令行默认突出结论和需修正的位置，可用 `--json` 查看完整数据。实际清理风险在内部首屏提示。脚本尚未生成时，不单凭这一点告警。

### 缺陷归并与业务影响

每个独立问题用一张卡。用 `run bug --cases` 关联实际失败场景，`--reqs` 只列受影响的需求。逐条对照失败断言，两边都填了需求时须有交集。相同场景和需求下仍须人工核对是否共因。按 PRD 分别核对业务规则和展示要求，修复验收只写有明确依据的内容。写清用户遇到的后果和已验证的绕行方式。

`--impact-kind` 可选。下面给本轮已有卡片补充业务影响分类。

```sh
selftest run bug --run "$RUN_ID" --round R1 --id BUG-02 --impact-kind outcome \
  --impact '首次点击拼写直接进入空小结，再次点击才能开始练习' --json
```

- `outcome` 表示业务结果、数据或权限错误，`interaction` 表示有替代路径的交互差异，`presentation` 表示违反明确展示要求，`advice` 仅用于没有违反明确预期的独立建议。未传时保留已有分类，新卡可留空。使用 `--file` 时按完整对象替换，在文件内填写 `impactKind`。未知值会被拒绝。
- 活动状态含 `open`、`reopened`、`not_retested`。按编号汇总活动 P0/P1 和关联明确失败的产品缺陷，只列非零严重度。含待复测卡时用「待处理缺陷」。独立体验建议不计入，也不能代替失败卡。分类有冲突或有失败缺卡时先核对，不能按失败数推算总数。即使误标为 `advice`，P0/P1 仍阻断提测。
- 先列活动产品缺陷，再列其他需跟踪问题。组内按 P0 至 P3 排，同级依次列业务结果、交互、未标注、展示、体验建议，其余保留登记顺序。排序不改编号和原文件。全轮汇总在筛选和截断前生成。

### 提测建议与报告核证

[提测判定规则](dev-plan/p1b-7-test-quality.md#1-五项决策)按轮次生效。场景、断言或需求失败以及活动 P0/P1 都会阻止放行。探索中违反明确预期的行为即使定为 P2/P3，也要记失败。独立的 P2/P3 体验建议不降低提测建议。没有可核实的核心实测时，不给出正向建议。已有核心实测、没有阻断，但仍有必要行为未验证或人工条件时，给出「有条件提测」。

1. 用 `run case`、`run bug` 记录事实，按需用 `run verdict` 记录初次人工建议。已有更正时，后续改判继续用 `run amend`，记录内部判断依据及剩余风险。最新更正优先，不能抹去失败事实。
2. 报告按内容生成章节。更正或正文待刷新时才显示状态，手写说明按[阶段 4 示例](skills/selftest/stages/04-report.md)成对追加到对应文件，未填写时不生成空区块。先用 `selftest report render --run <id> --round R1 --json` 预览主报告和明细，确认没有遗漏手工内容后追加 `--write --force` 刷新。仅改时间用 `--timing-only --write`。保留 CLI 生成的页尾版本与计时标记。已签收的存档无需为排版而刷新，正文变化后需重新核证和审阅。
3. 提交审阅前执行 `selftest evidence verify --run <id> --round R1 --require-actions --json`。查看 `ok` 判断核证是否通过，查看 `decision.headline` 和 `decision.businessReason` 判断是否提测，`decision.reason` 留作内部追溯。核证通过的报告可以明确写着“不建议提测”。冲突详见 `gates.report.issues`。更正后重新导出，已保存的外发文件不会自动同步。

`--require-actions` 检查全部独立核心缺口的原因和下一步，包括留在明细的待续测项。对照完整摘要、活动卡片的内容与顺序、受阻表及明细跟进项，并检查缺失或冲突的核心记录、失败缺卡、证据失效和敏感信息泄漏。仅未做可选探索、非核心场景部分覆盖或共享 REQ 尚未完整验证，不要求补测动作。

### 两道人工审核与交付版本

在工作台用「发送修改并重新预览」提出修改。核对目标环境、角色、写入用例与暂缓原因后，才用「确认此版本并执行」。新轮次需要重新确认。报告详情的「复核报告」只记录对本版内容的审阅，提测建议和清理权限保持独立。

在命令行先用 `selftest run review --run <id> --round R1 --json` 查看状态。仅在用户明确确认所展示版本后记录审核。下列两条命令分别在执行前和报告核证后使用。

```bash
selftest run review --run <id> --round R1 --gate charter --revision <charter.revision> --by "<审核人>" --note "<确认范围>"
selftest run review --run <id> --round R1 --gate report --revision <revision> --by "<审核人>" --note "<审阅意见>"
```

只有默认主报告的 `evidence verify --require-actions` 写入 `strict-v3` 核证记录。普通检查、指定 `--report` 或加 `--group-actions` 预览受阻合并与待续测分支均只读。核心全部受阻、尚无实测时，即使原因齐全也只保留草稿。已有核心实测且核证通过时，仍有核心缺口或缺少有效清单确认的报告为受限版。若核心已全部验证且证据完整，发现明确失败也可交付正式版，提测建议仍为「不建议提测」。

主报告页尾保留一个 `delivery:v3` 标识。旧策略签收仅供查阅，不必批量刷新。重新交付时核对清单，范围未变且确认有效可沿用，按新版刷新两份报告、严格核证并重新审阅。更改归属、缺陷分类、验收点、材料或正文均需重新核证和审阅。同版同结果重复核证或仅刷新生成的计时块可保留有效审阅。

审阅本身会更新版本。获准外发后重新预览，用最新完整 `revision` 执行 `export overview` 或 `export bugs` 的 `--revision` 校验。检测到版本变化会中止导出。未审阅、过期和缺少核证记录的材料均标明「仅供预览」。[交付与旧版处理](dev-plan/p1b-7-test-quality.md#72-核证历史与版本)

产品 HTML 和群简报只取业务字段和版本标识。简报按统一顺序保留前五张卡，另保留有下游复测要求的卡，按编号去重。群简报及 `--images none` 无图版均不嵌入截图。缺陷 ZIP 默认选活动卡，显式指定子集时保持顺序，仅收所选缺陷和必要材料。多张卡共用同一场景时，显式绑定各自的附件。预览与下载执行相同过滤，不转发测试侧续测清单、内部备注、审核身份、清理信息或工具诊断。外发前仍需人工复核截图。

### 首测耗时构成（P0，可选）

在目标项目的 `selftest/config.yaml` 中开启，省略或设为 `false` 沿用原流程。开启后再发起新的自测会话。

```yaml
execution:
  metrics:
    detailed_timing: true
```

- 步骤可选 `--worker W1 --group A --case SC-01`，仅用于归属。手工造数、找入口、准备 SQL 可加 `--category data`，登录用 `--category env`。`api request --case` 原有验收语义不变。
- 外部活动支持 `plan / data / db / env / analysis / report / external`，兼容 `fixture / recovery` 和原有 DB 事件。可传实测 `--duration-ms`，也可按下例配对，ID 在轮内唯一。漏记结束保留未知。只有实际全局等待记为 `external`。
- 建轮后记录规划，人工确认前后单独记录等待，确认后记一次 `start`。旧日志如先出现 `resume` 则沿用该执行起点。统计截至最后一条日志，确认前从建轮或更早的首条记录算起。未记录的建轮前活动无法追溯。续测段间等待单列。
- `exec` 和 `api` 统计 CLI 输出的 UTF-8 字节数，含换行和错误输出，批量请求只计整批回执。直接继承交互终端的子命令不计，宿主二次截断不在度量范围。桥接会话读取累计 Token 并写入当轮 `metrics.tokenUsage`。手工运行或事件缺失时报告显示未知，不能按字节估算。
- `api request --brief` 对成功 JSON 断言中超过 256 字节的实际值返回大小提示，保留失败详情和完整脱敏归档。仍需核对列表内容时配合 `--rows` 和 `--fields`，或读取归档。
- 确认后未归因间隔分为不足 5 秒、5 至不足 30 秒、至少 30 秒。另列同一执行者同场景连续 UI 间隔（以上区间的子集）。最长 5 段标出日志步骤序号、命令类别与可识别的场景编号。相邻关系不能证明耗时原因，跨段等待不计入。详细计时模式下执行明细引用主报告最终时间。
- `run metrics --from-log` 更新 `metrics.timing`。主报告末尾折叠的「耗时构成」展示确认前后构成、最长未归因间隔、核证阶段、最大回执和渲染时的 Token。报告阶段从最后一次业务操作到标准主报告本段首次严格核证通过，可能与其他分类重叠。缺少端点时保留未知。`cleanup gen` 关闭轮次后仍可记录，重复复核不会延长计时。续测使用 `run resume`。

```bash
# 非 CLI 活动示例，两次调用之间实际执行只读对账
selftest run log-step --run <id> --round R1 --activity --action db --event begin --operation-id check-1
selftest run log-step --run <id> --round R1 --activity --action db --event end --operation-id check-1

# report render --write 生成并补全主报告后，按原流程核证
selftest evidence verify --run <id> --round R1 --require-actions
# 核证通过、结束报告活动后，只刷新自动计时块，保留人工正文与执行明细
selftest run metrics --run <id> --round R1 --from-log
selftest report render --run <id> --round R1 --timing-only --write
```

[历史基线与试点条件](dev-plan/p0-baseline.md)

### 清单估时和写入追踪

清单在需求点之前用「执行组｜核心场景数｜预计耗时｜分工」声明分钟数。核对 `charter lint --json` 中的 `plan.groupEstimates` 和行号。组估时冲突或缺失时提示 `CORE_ESTIMATE_UNCLEAR`，不把部分组的合计当作完整预算。

已知主表的新建操作应提前登记意图。API 使用 `--record-table` 和 `--record-id-path`，成功核实主键后自动登记。角色浏览器示例如下。

```bash
selftest exec --run <id> --round R1 --case SC-04 --role teacher_a --write-table tasks -- agent-browser act click @e12 --wait-api /publish
# 仅在需要追踪原请求时使用同一会话，禁止重新点击
selftest exec --run <id> --round R1 --role teacher_a -- agent-browser wait-ready --wait-api /publish --request-id <原请求ID>
# 只读确认该行属于本轮新建后立即登记主键
selftest record add --run <id> --round R1 --case SC-04 --table tasks --record-id <主键> --created-by UI --resolve-entry <write.entry>
```

浏览器成功回执仅说明操作完成。HTTP 成功、超时或缺失请求 ID 都不能代替业务核对。出现 `RECONCILE_REQUIRED` 时按回执序号处理，序号从 1 开始，包含已核销的历史项。未核销时会阻断清理及同轮同表同场景的下一次受追踪写入。未声明追踪的操作无法自动保护。共享旧行只登记例外，禁止当作新建行清理。

## 4. 第 1 周多浏览器驱动对照演练

针对同一份 `charter.md`：

```bash
# R1 使用默认 agent-browser 跑完并写入 metrics 后，开启 R2 切换 playwright-mcp（无头）：
selftest run next-round --run <runId> --driver playwright-mcp

# （可选）开启 R3 切换 ego-browser（ego lite）：
selftest run next-round --run <runId> --driver ego-browser

# 生成多轮横向对照表：
selftest run compare --run <runId> --rounds R1,R2,R3
```

## 5. CLI 命令速查

[字段摘要、串行 UI 与跨角色批次示例及离线验证](dev-plan/p1a-pilot.md)

```bash
selftest doctor
selftest ui [--port 4318] [--no-open]
selftest init [--blackbox | --no-repo] [--backend-repo <path>] [--frontend-repo <path>] [--workspace-root <path>] [--local-skill]
selftest install-skill [--global | --local]
selftest config set-ego-profile --profile <profileId> [--role <role>] [--set-driver]
selftest mcp render [--db] [--playwright] [--headed] [--no-isolated] [--viewport 1280x800] [--storage-state <path>] [--write <path>]
selftest preflight --capabilities api,db,ui [--roles admin] [--driver agent-browser|playwright-mcp|ego-browser] [--ego-profile <id>] [--prd-url <url>]
selftest dispatch analyze [--base origin/main]
selftest run start --slug order-submit [--title "订单提交"] [--prd <path>...]
selftest charter lint --run <runId> [--json]
selftest run review --run <runId> --round R1 --json
selftest run next-round --run <runId> [--driver playwright-mcp|ego-browser] [--prd <path>...]
selftest run pace --run <runId> --round R1 [--all] [--json]
selftest run resume --run <runId> --round R1 [--target-min 30] [--roles teacher,student] [--all] [--json]
selftest run case --run <runId> --round R1 --id SC-01 --status 通过 --source "PRD §2.1" --verified-reqs REQ-01 --summary "提交后订单详情显示待付款" --evidence "截图=evidence/R1/SC-01.png" --json
selftest report render --run <runId> --round R1 --write --json
selftest api request --run <runId> --round R1 --case API-01 --label API-01_create --role admin --method POST --path /orders --body '{"name":"<runId>_A"}' --expect-http 200 --expect-json "code=200" --record-table orders --record-id-path data.id --capture orderId=data.id --json
selftest exec --run <runId> --round R1 --phase recover --role admin -- agent-browser verify "订单管理"
selftest exec --run <runId> --round R1 --role admin -- agent-browser wait-ready --text "订单管理"
selftest exec --run <runId> --round R1 --role admin -- agent-browser batch "open https://..." "wait --text 订单" "screenshot evidence/R1/SC-01.png"
selftest exec --run <runId> --round R1 --role admin -- agent-browser snapshot -i
selftest exec --run <runId> --round R1 --role admin -- agent-browser discover
selftest api request --run <runId> --round R1 --role admin --path /orders --pick data.items --where status=paid --max-items 3 --json
selftest api batch --run <runId> --round R1 --role admin --file fixtures.json --json
selftest evidence verify --run <runId> --round R1 --group-actions --json  # 只读预览受阻合并与续测分支
selftest evidence verify --run <runId> --round R1 --require-actions --json  # 交付前严格核证
selftest exec --run <runId> --round R3 --phase exec --driver ego-browser -- ego-browser nodejs -e '...'
selftest run log-step --run <runId> --round R2 --phase exec --driver playwright-mcp --action "click submit" --ok true --duration-ms 420
selftest run metrics --run <runId> --round R1 --from-log --auth-failures 0 --notes "stable"
selftest run amend --run <runId> --round R1 --conclusion "建议提测" --resolve ENV-01 --note "环境恢复后核心路径均已验证" --ref report-R1-recheck-addendum.md
selftest run compare --run <runId> --rounds R1,R2,R3
selftest record add --run <runId> --round R1 --table orders --record-id 10086 --case TC-01 --created-by "api:POST /orders"
selftest record unregistered --run <runId> --round R1 --table audit_logs --case TC-01 --created-by "api:POST /orders" --reason "no pk returned"
selftest expect check [--req-version "PRD-123 v4"] [--prd <path>...]
selftest expect propose --feature order-submit --file ./tmp.yaml
selftest expect confirm --id EXP-order-submit-001 --by zhangsan --source "PRD-123 §4.2"
# 账本变动后旧脚本作废。未核对例外会阻断整轮 SQL，仅生成注释。
# 主键误登用 record correct --record-id <ID> --exclude，换主键用 --new-id，改归属用 --new-case
# 逐项人工核对后用 record correct --resolve-entry <轮内序号，从1开始>
# 以上均需 --run、--round、--table 和 --reason。确认解除阻断后再由人工执行。
selftest cleanup gen --run <runId> --round R1
selftest cleanup mark-cleaned --run <runId> --round R1
selftest evidence verify --run <runId> --round R1  # 只读检查，不写核证记录
selftest evidence sanitize --path selftest/runs/<runId>-order-submit
```
