# selftest-kit

面向 **Java Spring Boot + Vue Web 研发**的提测前 AI 本地自测工具包（主力适配 **Codex**，原生支持单仓库与前后端分离双仓库）。

基于《AI 本地测试方案 v1.3》构建：
- **Codex Skill（`skills/selftest/`）**：固化阶段 0–5 标准工作流、人工双闸门与安全红线。
- **确定性 TypeScript CLI（`selftest`）**：把 `runId` 防碰撞、单/双仓库 diff 保守升档检测、预期失效匹配（`invalidate_on.paths`）、`run.json` 原子登记、子表优先的 `WHERE id IN (...)` 清理 SQL 生成、脱敏扫描和多驱动横向对比固化为确定性脚本。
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

### 编辑 `selftest/config.yaml`

只需按需改几项：
- **必填**：`env.frontend_base_url`、`env.api_base_url`（以及可选的 `env.health_check_url`）
- **按需（查库）**：`database.enabled: true`，并推荐填写 `database.source_id` 锁定用户级 `dbhub.toml` 里的测试库（防多库选错/误连生产）
- **按需（UI）**：`browser.enabled: true`，设置 `driver`（`agent-browser` / `playwright-mcp` / `ego-browser`）、角色登录态及 `e2e_output_dir`（默认 `./selftest/e2e`）。
  - 使用 `playwright-mcp` 时，运行 `selftest mcp render --playwright` 默认已加上 `--headless --isolated`，不会弹窗抢焦点（临时看画面可传 `--headed`）。
  - 使用 `ego-browser` 时，只需配置 `browser.ego.profile_id`（或在启动测试 prompt 中告知 Agent 要用的 Profile，由 Agent 调 `selftest config set-ego-profile` 写入）即可开测；执行前会自动调用本机 `ego-browser skill` 对齐最新版本。

> 建议：可按需把 `templates/codex/AGENTS-selftest.md.tmpl` 的精简规则贴入仓库或父目录的 `AGENTS.md`。

## 3. 在独立 Codex 会话中开测

在配置好 `selftest/` 的目录（双仓库即共同父目录）另开一个干净的 Codex 会话（不带编码历史），贴入需求要点并唤起 `selftest` Skill（可参考 `templates/codex/qa-selftest-prompt.md`）：

1. Codex 自动跑 **阶段 0 预检** + **阶段 1 清单生成**（`dispatch analyze` + `expect check`）→ 产出 `charter.md` 并**暂停在人工闸门 1**。
2. 你审查清单后回复确认，Codex 执行 **阶段 2–4**（单测/接口/DBHub 对账 + 实时 `record add` + 浏览器 UI 自测 + `evidence verify` 递归核查与脱敏）→ 产出简短主报告 `report-R1.md`（重路径附执行明细 `details-R1.md`）与 `cleanup-R1.sql` 并**暂停在人工闸门 2**。
3. 你审报告、挑有价值的预期执行 `selftest expect confirm --id <EXP-id> --by <你的名字>`、核对行数后手工执行 `cleanup-R1.sql` 并运行 `selftest cleanup mark-cleaned --run <runId> --round R1`。

> 阶段 0–4 **绝不修改业务仓库代码**；只有阶段 5 经你明确同意，才会把极少数高频核心链路沉淀到 `backend.test_output_dir`（JUnit5）或 `browser.e2e_output_dir`（默认 `./selftest/e2e`）。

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

```bash
selftest doctor
selftest ui [--port 4318] [--no-open]
selftest init [--backend-repo <path>] [--frontend-repo <path>] [--workspace-root <path>] [--local-skill]
selftest install-skill [--global | --local]
selftest config set-ego-profile --profile <profileId> [--role <role>] [--set-driver]
selftest mcp render [--db] [--playwright] [--headed] [--no-isolated] [--viewport 1280x800] [--storage-state <path>] [--write <path>]
selftest preflight --capabilities api,db,ui [--roles admin] [--driver agent-browser|playwright-mcp|ego-browser] [--ego-profile <id>]
selftest dispatch analyze [--base origin/main]
selftest run start --slug order-submit [--title "订单提交"]
selftest run next-round --run <runId> [--driver playwright-mcp|ego-browser]
selftest api request --run <runId> --round R1 --case API-01 --label API-01_create --role admin --method POST --path /orders --body '{"name":"<runId>_A"}' --expect-http 200 --expect-json "code=200" --record-table orders --record-id-path data.id --capture orderId=data.id --json
selftest exec --run <runId> --round R1 --phase exec --driver agent-browser -- agent-browser snapshot -i
selftest exec --run <runId> --round R3 --phase exec --driver ego-browser -- ego-browser nodejs -e '...'
selftest run log-step --run <runId> --round R2 --phase exec --driver playwright-mcp --action "click submit" --ok true --duration-ms 420
selftest run metrics --run <runId> --round R1 --from-log --auth-failures 0 --notes "stable"
selftest run amend --run <runId> --round R1 --conclusion "可提测" --resolve ENV-01 --note "对齐 settings-cx.xml 补跑单测全绿" --ref report-R1-unit-addendum.md
selftest run compare --run <runId> --rounds R1,R2,R3
selftest record add --run <runId> --round R1 --table orders --record-id 10086 --case TC-01 --created-by "api:POST /orders"
selftest record unregistered --run <runId> --round R1 --table audit_logs --case TC-01 --created-by "api:POST /orders" --reason "no pk returned"
selftest expect check [--req-version "PRD-123 v4"]
selftest expect propose --feature order-submit --file ./tmp.yaml
selftest expect confirm --id EXP-order-submit-001 --by zhangsan --source "PRD-123 §4.2"
selftest cleanup gen --run <runId> --round R1
selftest cleanup mark-cleaned --run <runId> --round R1
selftest evidence verify --run <runId> --round R1
selftest evidence sanitize --path selftest/runs/<runId>-order-submit
```
