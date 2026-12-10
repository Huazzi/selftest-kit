# 阶段 2：接口与数据库对账（按调度拉起）

仅当定稿清单的调度包含后端单测、接口或 DBHub 时执行。先便宜后昂贵：后端存在阻塞性缺陷时，可先止损汇报，不必继续跑 UI。

## 操作步骤

### 1. 运行已有单测 / 接口测试
- 使用 `selftest/config.yaml` 中的 `backend.test_cmd`（如 `mvn test`）运行受影响模块已有单测。
- **构建配置核对**：若 Maven 出现私有依赖解析失败或“0 条测试执行”，先核对 IDEA `.idea/workspace.xml` 的 `userSettingsFile`（是否漏传 `-s <settings.xml>`）、JDK 版本（`JAVA_HOME`）以及 `pom.xml` 是否默认 `<skipTests>true</skipTests>`（需补 `-DskipTests=false -Dmaven.test.skip=false`）。只提取配置文件路径，**绝不读取或输出 `settings.xml` 中的仓库密码/认证信息**。不要在未核对 IDEA 配置前直接断定“私有 SDK 缺失”。
- **红线**：绝不能为了让单测通过而修改业务代码或已有测试断言。单测失败直接记录证据并报告。

### 2. 执行清单中的新增/变更接口用例（优先内置发包器，不依赖浏览器）
- 仅请求 `selftest/config.yaml` 中配置的 `env.api_base_url` 测试环境接口，严禁请求生产地址。
- **首选 `selftest api request` 直连发包**（即使 `browser.enabled: false` 也无需启动浏览器；自动内存读 `selftest/auth/<role>.json` 拼 Cookie / Token、自动脱敏落盘精简证据、支持双层断言、自动记账与变量串联）：
  ```bash
  # 示例：创建写接口 + 双层断言 + 自动记账 + 捕获变量 + 落盘精简证据
  selftest api request \
    --run <runId> --round <R1> --case <TC-01> --label <API-01_create> \
    --role <role> \
    --method POST --path /xxx/create \
    --body '{"name":"<runId>_测试数据"}' \
    --expect-http 200 --expect-json "code=200" \
    --record-table <主表> --record-id-path data.id --record-marker "<runId>_测试数据" \
    --capture entityId=data.id \
    --json

  # 示例：列表类接口加 --filter-run-id（或 --pick），避免把大量无关历史数据存进证据
  selftest api request \
    --run <runId> --round <R1> --case <TC-02> --label <API-02_list> \
    --role <role> --method GET --path /xxx/list \
    --filter-run-id --expect-http 200 --expect-json "code=200" --json

  # 示例：匿名未登录拦截测试（不传 --role）或跨角色越权测试（引用 {{var:entityId}}）
  selftest api request \
    --run <runId> --round <R1> --case <TC-03> --label <API-03_denied> \
    --role <other_role> --method PUT --path /xxx/rename \
    --body '{"id":"{{var:entityId}}","name":"hack"}' \
    --expect-http 200 --expect-json "code=400" --json
  ```
- **仅在兜底时借浏览器发包**：若某接口强依赖前端 JS 运行时签名或内存态加密导致纯 HTTP 无法调用，才退回在浏览器会话中执行同源 `fetch`。
- 构造写操作请求体时，名称、备注等非受限文本字段**尽量带上 `runId` 前缀**（例如 `261209kfma_测试订单A`）。
- 涉及“状态不变”类校验（如无权限拒绝、旧 `versionToken` 提交后状态未变），**操作前先通过 DBHub 拍快照**（记录相关字段初始值）并保存至 `evidence/R<n>/`。
- 若 `selftest api request` 返回 `sessionExpired: true`（HTTP 401 或 302 跳登录页），立即停止并请研发刷新对应角色的 `selftest/auth/<role>.json`。

### 3. 写操作实时登记（严禁攒到最后）
1. 主记录推荐通过 `selftest api request` 的 `--record-table` + `--record-id-path` 在请求成功当场自动登记；如未自动登记，拿到主记录 ID 后立刻调用：
   ```bash
   selftest record add \
     --run <runId> --round <R1> \
     --table <主表> --record-id <实际ID> \
     --case <TC-xx> --created-by "api:<METHOD /path>" \
     --marker "<字段含runId或null>" --json
   ```
2. 若涉及落库核对或存在子表/级联写入，立即通过 DBHub（只读 SQL）顺外键查出所有子表/级联记录 ID，并逐条登记（务必填写 `--parent "<父表>:<父ID>"`，供阶段 5 拓扑生成子表优先的清理 SQL）：
   ```bash
   selftest record add \
     --run <runId> --round <R1> \
     --table <子表> --record-id <子记录ID> \
     --case <TC-xx> --created-by "cascade" \
     --parent "<主表>:<主记录ID>" --json
   ```
3. 若接口未返回 ID 且用业务唯一键仍查不到，立即登记为未登记数据：
   ```bash
   selftest record unregistered \
     --run <runId> --round <R1> \
     --table <表名> --case <TC-xx> \
     --created-by "api:<METHOD /path>" \
     --reason "<原因>" --hint "<业务键或runId标记>" --json
   ```

### 4. 数据库对账与机械判定
- 通过 DBHub 按登记的 ID 查询测试库（**若 `selftest/config.yaml` 配置了 `database.source_id`，所有查询必须严格限定在该 `source_id` 下，严禁查其他库**），逐字段核对落库值与预期（状态码、错误码、响应字段、DB 字段、操作前后快照）。
- 若实际结果偏离已确认预期 `EXP-xxx`：只记录 **“偏离 EXP-xxx”** 并附证据，不修改预期文件。
- 所有接口精简证据 JSON 和 SQL 查询结果保存到 `<runDir>/evidence/<round>/`，保留排障关键字段（如 `code`、`msg`、`traceId`、断言结果与落库值），不堆积无关响应头或冗余历史列表。
