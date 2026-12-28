# selftest-kit

面向 **Web 产品功能与业务逻辑**的提测前 AI 本地自测工具包（主力适配 **Codex**）。

它让 AI 站在**真实用户与产品视角**，以 PRD 和已确认预期为准执行黑盒验证，并把清单门禁、取证核验、写入记账、清理脚本与交付导出固化为确定性工具链——**不拿源码倒推预期、不擅改业务代码、不污染测试库**。

## 它能做什么

- **PRD 黑盒验收，拒绝“实现自证”**：围绕 `FUNC / RULE / ERR / VIEW / CONS` 五大维度与 `REQ` 需求点生成可追溯清单，通过 `selftest charter lint` 校验预期来源；原生支持**前后端双仓库**、**单仓库**与**零仓库纯黑盒**（仅需 PRD + 测试服地址，适合回归旧功能）。
- **UI + 接口 + 数据库协同取证**：内置三套可插拔浏览器驱动（默认 `agent-browser`，可选 `playwright-mcp`、`ego-browser`），支持批量动作、接口精简取证与按需只读 DB 对账；每条通过/失败结论均需绑定本轮证据并经过脱敏扫描。
- **两道人工闸门，守住数据安全**：清单经你确认后才开测，报告经严格核证后才提交审阅；所有测试写入即时登记主键，自动生成先子表后父表的 `cleanup-R<n>.sql`，由人工核对后执行。
- **一屏看清结论，按场景交付结果**：主报告首屏聚焦「提测建议 / 缺陷列表 / 核心受阻」，完整明细收入附表；配套本地工作台（`selftest ui`）支持可视化发测、审阅、复制修复提示词，以及一键导出**离线总览 HTML**、**群简报**与**缺陷交接 ZIP**。
- **跨轮复用与演进（可选）**：支持维护本地已确认预期库（随 PRD/代码变更自动标 `needs_review`）、沉淀本机项目资产（造数/页面流程），以及多轮复测和不同浏览器驱动横向对比。

**核心组成**：Codex Skill（`skills/selftest/` 标准工作流与红线）+ `selftest` CLI（确定性状态管理与门禁）+ 本地 Web 工作台（`selftest ui`）。

![selftest-kit 一轮 AI 本地自测闭环与两道人工闸门](docs/images/selftest-workflow.svg)

---

## 1. 安装（本机一次完成）

**环境要求**：Node.js 20+ LTS、Git，以及已安装的 Codex。

### 方式 A：从源码本地安装

```bash
cd selftest-kit
npm install
npm run build
npm link
```

### 方式 B：从发布包安装

```bash
npm install -g ./selftest-kit-0.1.0.tgz
```

### 安装全局 Skill 并体检

```bash
# 将 Codex Skill 安装到 ~/.agents/skills/selftest/（所有项目通用）
selftest install-skill --global

# 一键体检本机工具链（不依赖具体项目配置）
selftest doctor
```

> **关于浏览器与数据库依赖（按需准备，不必提前折腾）**：
> - **UI 浏览器**：默认驱动为 `agent-browser`。如需执行 UI 自测，按 `selftest doctor` 提示安装即可（`npm install -g agent-browser`，本机无 Chrome 时再补 `agent-browser install`）。
> - **数据库只读对账**：复用你在用户目录（如 `~/.config/dbhub/dbhub.toml` 与 `~/.codex/config.toml`）配好的 DBHub MCP，无需在业务仓库重复填密码；未配置时可运行 `selftest mcp render --db` 生成参考配置。

---

## 2. 项目接入与配置

在目标工作目录执行初始化，所有自测文件都会收口在 `selftest/` 下，不侵入业务代码：

```bash
# 场景 A：前后端分离双仓库（推荐在共同父目录执行，一份清单统筹全栈）
selftest init --backend-repo ./backend-springboot --frontend-repo ./frontend-vue

# 场景 B：单仓库（自动写入 .git/info/exclude，不改动团队 .gitignore）
selftest init

# 场景 C：零仓库纯黑盒（无需代码仓和 Git，有 PRD + 测试服即可开测）
mkdir my-feature-test && cd my-feature-test
selftest init --blackbox
```

![selftest-kit 三种项目接入模式与工作区边界](docs/images/repo-modes.svg)

初始化后的目录结构如下：

```text
selftest/
├─ config.yaml          # 环境地址、浏览器驱动、角色登录态、数据库等配置
├─ auth/                # 角色登录态文件（如 admin.json、student.json）
├─ expectations/        # 本地已确认预期库（可选）
├─ e2e/                 # 阶段 5 按需沉淀的 E2E 脚本默认目录
└─ runs/<runId>-<slug>/ # 每轮自测产物（charter.md / report / details / cleanup SQL / evidence）
```

### 编辑 `selftest/config.yaml`

按实际测试需要修改关键项（也可启动 `selftest ui` 在「配置与体检」页可视化编辑）：

```yaml
project:
  name: "my-system"
  repo_mode: multi                     # none（纯黑盒）| single | multi

env:
  frontend_base_url: http://localhost:3000   # 【必填】测试服前端地址（严禁填生产）
  api_base_url: http://localhost:8080        # 【必填】测试服接口地址
  # health_check_url: http://localhost:8080/actuator/health

browser:
  enabled: true
  driver: agent-browser                # agent-browser（默认）| playwright-mcp | ego-browser
  roles:
    admin:
      state_file: ./selftest/auth/admin.json # 角色登录态（SSO/验证码场景可手工登录后保存）
      verify_url: /dashboard
      expired_indicator: /login

database:
  enabled: false                       # 需要只读查库对账与清理记账时改为 true
  # source_id: test_database           # 强烈建议指定，锁定用户级 dbhub.toml 中的测试库

backend:
  run_unit_tests: false                # 默认关闭；黑盒主流程不跑代码层单测
```

补充提示：
- **保存登录态**：遇到 SSO/验证码时，可手工登录一次并保存会话状态文件到 `selftest/auth/<role>.json`（`agent-browser` 用 `agent-browser state save`）。
- **其他浏览器驱动**：切到 `playwright-mcp` 时可运行 `selftest mcp render --playwright`（默认无头隔离，不抢焦点）；切到 `ego-browser` 时通过 `selftest config set-ego-profile --profile <id> --set-driver` 绑定 Profile。
- **共享测试环境**：多人共用同环境或同账号时，可在角色下配置脱敏的 `account_alias` 和 `data_scopes`，预检会自动提示并发冲突。
- **可选增强项**：可在 `execution` 下开启 `assets`（本机项目资产复用）或 `metrics.detailed_timing`（首测耗时构成统计）；也可按需把 [AGENTS-selftest.md.tmpl](templates/codex/AGENTS-selftest.md.tmpl) 规则加入项目 `AGENTS.md`。

---

## 3. 使用示例

### 示例一：使用本地工作台（推荐）

在已初始化的项目目录启动工作台（仅监听本机 `127.0.0.1`）：

```bash
selftest ui
```

浏览器自动打开 `http://localhost:4318`，按界面引导完成整轮自测：

1. **发起自测**：点击右上角「+ 新建自测」，选择本地 PRD 文件/目录，或粘贴需求要点与飞书文档链接，桥接 Codex 启动隔离自测会话。
2. **人工闸门 1（确认清单）**：Codex 完成环境预检与 `charter.md` 生成后自动暂停。在工作台核对核心范围、角色与拟写入项，可点「发送修改并重新预览」调整，确认无误后点击「确认此版本并执行」。
3. **人工闸门 2（审阅结论）**：执行并核证完成后，在首屏直接查看**提测建议、按业务影响排序的缺陷列表、受阻核心路径**及执行明细，确认后点「复核报告」。
4. **修复与分享**：
   - 自己修 Bug：在缺陷卡片一键复制修复 Prompt；
   - 发给产品/群里同步：点击「导出与分享」生成单页离线 HTML 或群简报；
   - 转交同事修复：导出仅含选中缺陷与精简证据的 `.zip` 交接包；
   - 数据清理：在清理页核对 `cleanup-R1.sql` 影响行数后手工执行并标记已清理。

### 示例二：在独立 Codex 会话中直接开测

在项目根目录（双仓库即共同父目录）打开一个新的 Codex 会话（**不携带编码对话历史**），发送如下提示（完整模板见 [qa-selftest-prompt.md](templates/codex/qa-selftest-prompt.md)）：

```text
请用 selftest Skill 独立完成提测前自测，按 PRD 黑盒验收，不修改业务代码或单测。
需求与范围：./docs/prd-order-submit.md（重点关注优惠券叠加与库存扣减异常）

先预检并生成清单，校验通过后展示核心范围、外部依赖、拟写入范围及待确认项，等我确认再测。
```

典型四步交互流程：

1. **预检与规划**：Codex 执行 `selftest preflight`、建轮（`selftest run start`）、生成 `charter.md` 并通过 `selftest charter lint`，随后在**闸门 1** 暂停。
2. **黑盒执行与取证**：你回复确认后，Codex 自动执行浏览器 UI、接口验证与只读 DB 对账，即时登记写入主键并保留脱敏证据。
3. **核证与汇报**：Codex 生成精简主报告 `report-R1.md`、执行明细 `details-R1.md` 与 `cleanup-R1.sql`，通过 `selftest evidence verify --require-actions` 严格核证后在**闸门 2** 暂停汇报。
4. **人工清理收尾**：确认清理脚本无阻断并核对行数后，手工在测试库执行 `cleanup-R1.sql`，再标记已清理：
   ```bash
   selftest cleanup mark-cleaned --run <runId> --round R1
   ```

### 示例三：复测、导出与驱动对照

```bash
# 1. 修复 Bug 后开启新一轮复测（复用同一份 charter.md 与目录）
selftest run next-round --run <runId>

# 2. 切换浏览器驱动演练并生成多轮横向对比表
selftest run next-round --run <runId> --driver playwright-mcp
selftest run compare --run <runId> --rounds R1,R2

# 3. 导出离线总览 HTML / 群简报 / 精简缺陷交接 ZIP
selftest export overview --run <runId> --round R1 --format html
selftest export overview --run <runId> --round R1 --format text
selftest export bugs --run <runId> --round R1 --bugs BUG-01,BUG-02
```

---

## 4. 常用命令速查

所有 CLI 命令与参数均已内置中文帮助，随时运行 `selftest --help` 或 `selftest <子命令> --help` 查看完整选项（全局支持 `--json`）：

| 类别 | 常用命令 | 说明 |
| --- | --- | --- |
| **环境与配置** | `selftest doctor` / `selftest init` / `selftest install-skill` | 环境体检、初始化工作区、安装/同步全局 Skill |
| | `selftest mcp render --db \| --playwright` | 生成 Codex 的 DBHub 或 Playwright MCP 配置段 |
| | `selftest preflight --capabilities ui,api,db --roles <roles>` | 按本次所需能力执行阶段 0 预检与冲突提示 |
| **工作台与轮次** | `selftest ui [--port 4318]` | 启动本地 Web 工作台 |
| | `selftest run start \| next-round \| status \| pace \| resume` | 建轮、开启复测、查看状态、预算进度与分段续测 |
| | `selftest run review --run <id> --round R1` | 查看或记录清单确认与报告审阅版本 |
| **门禁与交付** | `selftest charter lint --run <id>` | 校验清单的需求覆盖与预期来源（防源码倒推） |
| | `selftest report render --run <id> --round R1 --write` | 渲染主报告 `report-R<n>.md` 与明细 `details-R<n>.md` |
| | `selftest evidence verify --run <id> --round R1 --require-actions` | 严格核证证据链、报告一致性与文本脱敏 |
| | `selftest export overview \| bugs` | 导出离线 HTML 概览、群简报或缺陷交接 ZIP |
| **记账与清理** | `selftest record add \| list \| correct` | 登记、查看或更正本轮测试写入主键 |
| | `selftest cleanup gen \| mark-cleaned` | 按子表优先生成清理 SQL，并在人工执行后标记 |
| **预期与资产** | `selftest expect check \| list \| confirm \| retire` | 检查、确认或停用本地已确认预期库 |
| | `selftest assets bootstrap \| find \| index` | 初始化、检索与索引本机项目资产（可选） |

---

## 5. 安全红线

- **严禁触碰生产环境**：业务请求仅发往 `config.yaml` 配置的测试服地址；配置了 `database.source_id` 时严禁跨库查询。
- **阶段 0–4 绝不改业务代码**：发现缺陷只记录证据和排查线索，不修改业务源码或已有单测；仅在阶段 5 经你明确同意后，才按需沉淀少量核心回归脚本。
- **只读查库 + 人工清理**：数据库通道严格只读；清理 SQL 仅按已登记主键生成 `WHERE id IN (...)`，存在未核销例外或依赖冲突时自动阻断生成，必须人工核对后执行。
- **严控凭据外泄**：文本报告与证据自动做脱敏扫描，但图片内容无法自动扫描，**外发含截图的 HTML 或 ZIP 前请人工复核画面**。

---

## 6. 进阶参考

- **完整工作流规范与阶段指引**：[skills/selftest/SKILL.md](skills/selftest/SKILL.md)（含 [预检](skills/selftest/stages/00-preflight.md)、[资产装配](skills/selftest/stages/00b-bootstrap.md)、[规划](skills/selftest/stages/01-plan.md)、[接口与库](skills/selftest/stages/02-api-db.md)、[UI 执行](skills/selftest/stages/03-ui.md)、[报告核证](skills/selftest/stages/04-report.md)、[收尾](skills/selftest/stages/05-finalize.md)）
- **模板文件**：[config.yaml.tmpl](templates/config.yaml.tmpl)、[qa-selftest-prompt.md](templates/codex/qa-selftest-prompt.md)、[AGENTS-selftest.md.tmpl](templates/codex/AGENTS-selftest.md.tmpl)
- **多宿主适配说明**：[adapters/README.md](adapters/README.md)
- **演进设计与验收记录**：[docs/dev-plan/README.md](docs/dev-plan/README.md)
