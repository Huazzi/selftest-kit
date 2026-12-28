# 阶段 2：黑盒接口边界验证与后台 DB 数据守卫

本阶段配合阶段 3（真实浏览器 UI 主战场）执行，聚焦两件最适合在外部接口与数据库层高效完成的事：
1. **外部黑盒接口补强**：高速覆盖 UI 上难以逐一构造的异常入参、权限越权、匿名拦截、并发冲突与边界规则（`RULE` / `ERR`）；
2. **幕后 DB 只读对账与写操作记账**：核实页面/接口操作已真实落库（防前端“假成功”），并实时登记写操作 ID 以生成安全清理 SQL。

> **关于代码层单测**：产品黑盒测试**默认不执行** `mvn test` / `vitest`。仅当 `selftest/config.yaml` 显式配置了 `backend.run_unit_tests: true` 或用户在人工闸门 1 明确要求加跑时，才按文末第 4 节执行。

## 操作步骤

阶段 2 与 3 共用一个时间预算，开始前按 [阶段 3 的节奏](03-ui.md) 记一次带 `--target-min` 的起点。
- 先确认样本能触发要验的规则，再按[阶段 3](03-ui.md)逐条绑定 REQ。例如九个不同单词都进入复习池，只能证明这个样本无重复。同词正常节点与补充节点同日到期时，才可验证是否合并及如何选档。优先保留操作后会消失的前态，缺关键样本时保留必要缺口。
- 执行前声明关键断言的材料。例如 `run case --bind '删除返回204=REQ-01' --require-evidence '删除返回204=http'` 仅核查有状态码，实际值用 `api request --expect-http 204` 等方式比对。内容断言用 `json:data.id` 或 `array:data.list`，路径从响应正文起算。涉及拒写和落库时，分别绑定 `db:前态,db:后态` 对应的独立脱敏 JSON，并按主键核对实际值。优先用 `--brief` 保留完整脱敏 JSON，成功断言的大值从归档核对。筛选、截断和字段投影可能改变结构，不能把筛选结果当作原始列表。
- 先按原请求编号检查本轮归档。缺正文不能推断空列表，创建回执也不能证明发布后的排序。仅当契约确实只要求状态码时才用 `http`。例如已判定的 A01 原先沿用默认规则，核实删除成功按约定只返回 204 后，可用 `run case --id SC-01 --require-evidence '@A01=http' --binding-reason '已核对删除契约，成功只返回 204 无正文'` 更正，并追加本轮的 `--run` 和 `--round`。按[阶段 3](03-ui.md)核对重新计算的结果，禁止为补证重放写入。
- **API-First 提速原则**：能通过真实业务接口完成的**批量造数**（建教辅/多状态任务/多格式文件/多引用样例）和**纯规则边界校验**（越权、匿名、字段校验、去重与排序响应），**优先使用 `selftest api request` 高速完成**，严禁为了造一批前置数据在浏览器里逐帧点击几十上百次。
- 先确认角色、测试库、目标数据归属、可见范围和关键关联。需要控制前后态就按真实契约新建，能独立查看的断言可复用已核实的历史样例。写后立即查验并登记，不能为提速延迟记账。
- DB 失联时暂停依赖它的写入，按下方流程恢复。可并行推进独立只读断言。

### 执行途中 DBHub 恢复

由 Agent 通过配置的 DBHub MCP 执行探测。CLI 记录实际结果并在 `run pace`、`exec` 和 `api request` 提示下个动作。每次事件调用 `selftest run log-step --run <id> --round R1 --activity --action <事件> --duration-ms <实测毫秒> --note "<脱敏依据>" --json`。SQL 字段错误先修正查询，不能据此认定断连。目标不符时立即停止，禁止切源。

1. 连接错误或超时时记录 `db-down`。标记已提交但结果未知的请求，保留响应及可确认的 ID，能登记的立即登记。不要重放写请求。
2. 同一测试源先做 `SELECT 1` 并核实返回源，再做最小目标查询，例如只读指定表的一个主键或按已知 ID 查询。两项都成功才记录 `db-probe --ok true`，否则记录 `db-probe --ok false`。首次失败先做独立只读检查，再做第二轮，可将慢元数据查询缩到单表单列。两轮都失败后停止连续尝试，继续其他可执行路径。出现网络恢复等新证据后可重新探测。
3. 探测通过后用 `selftest record list` 核对在途主子记录与共享副作用，补登记并确认写入归属。仅在核对完成后记录 `db-ready`，从未完成步骤继续正常新建、修改与断言。中断后通过 `run pace --json` 的 `dbRecovery` 接续。
4. 用 `run pace --json` 的 `coreGaps` 检查全部必要分支，结合 `coreCoverage.independentChecks` 和清单「可独立验证」列寻找只读路径。能核对的子断言配证据，未完成的写入分支保留真实原因和解除条件。只有必要前提实际失败且没有任何目标断言的用例才可整项列阻塞。即使核心已测完，仍须处理 `dbRecovery` 与 `ledgerWarning`，核实未决写入和清理依赖。

### 1. 零仓库 / 黑盒模式下的接口发现优先级
若本轮未绑定代码仓库（`repo_mode: none`）或不查阅源码，按以下优先级确定待测接口，**绝不瞎猜路径**：
1. 优先读取 `selftest/config.yaml` 中配置的 `backend.openapi_url`（若有）；
2. 其次在阶段 3 走真实浏览器 UI 流程时，从浏览器网络请求中观察并记录核心业务接口（保留 `host + path` 与请求结构，脱敏认证信息），再用 `selftest api request` 做异常输入/越权/并发边界验证；
3. 若两者皆不可得，则本轮仅执行真实浏览器 UI 测试，并在阶段 4 报告中明确标注 **「接口层未覆盖（纯 UI 黑盒模式）」**。

### 1.1 每个核心执行组的准备顺序

1. **确定契约**。优先看已提供的 OpenAPI。需要从页面发现时，在已核验角色的具体页面完成一次列表查询，再运行 `selftest exec --run <id> --round R1 --role <role> -- agent-browser discover`。只读取该会话已有网络记录，输出配置 API 前缀下的候选方法与相对路径。核实动态段、必填字段、分页和业务成功码。路径本身不能证明可写或有权限。
2. **筛选可复用样例**。例如 `selftest api request --run <id> --round R1 --role <role> --label list-a --path <列表路径> --expect-http 200 --expect-json code=200 --pick data.items --where status=published --where hasVideo=true --max-items 3 --json`。按实际契约替换字段和断言。多个 `--where` 对单个数组逐条取交集，支持等值和 `字段~子串`，在截断前执行。只筛选当前响应的脱敏展示与证据，断言检查原响应。读取 `_matchedCount`，核对候选 ID 的详情、角色、单位及权限。当前页为空不能证明全库无样例。不对历史样例做破坏性修改，不把查询结果当作已完成 UI 验证。
   对大列表优先用 `--label <新标签> --brief --request-pick switchTime --pick data.total --rows data.list --fields id,startTime,endTime --max-items 30`，按契约选择字段。保留完整脱敏 JSON 证据，断言仍检查原响应。不与 `--where`、过滤参数混用。核对 count、shown 和 missingArray。行投影的 missingFields 按字段列出已展示行的零基下标，例如 `{"submitTime":[0,2]}` 表示第一和第三行缺键，显式 null 不列入。未展示行仍需查原证据。缺行、缺键或 null 有歧义时读取证据，完整排序与去重须覆盖全部命中行。
3. **按场景创建数据**。需要特定前后态、对照组或独立写入时直接新建。多个已确认的一次一条的 JSON 创建请求可写到私有临时文件，执行 `selftest api batch --run <id> --round R1 --role <role> --file <临时文件> --json`。以下仅演示格式，替换为已确认的业务契约、唯一标签和本轮标记，不填凭据。

```json
[
  {"label":"book-a","path":"/books","body":{"name":"<runId>_A"},"expectHttp":200,"expectJson":["code=200"],"recordTable":"book","recordIdPath":"data.id","capture":["book=data.id"]},
  {"label":"task-a","path":"/tasks","body":{"bookId":"{{var:book}}"},"expectHttp":200,"expectJson":["code=200"],"recordTable":"task","recordIdPath":"data.id","recordParent":"book:{{var:book}}"}
]
```

4. **核对写入**。批次只支持配置服务的相对路径，默认 POST，可指定 PUT 或无 body、无账本字段的 GET 回读。可逐步指定 role，默认沿用命令角色。`{{var:name}}` 按字符串展开，`--params name=value` 对应 `{{param:name}}`，完整字段使用 `{{step:book-a.data.id}}` 可保留上一响应字段类型。每条单独断言、保存证据并登记主键，失败立即停止，已完成请求不回滚。遇到超时、断言失败、主键或变量缺失，先对账并补登记未确认的写入，账本已核对后，用同一轮同一文件和参数加 `--resume` 跳过已登记写入与成功读取。出现 RECONCILE_REQUIRED 禁止自动重放。缺失非主键字段时单独只读补证，不能使用猜测值。
创建多个关联行、文件上传或需要人工核验中间态时拆成单次操作，逐笔核对主子表及外部资源。DB 失联按上方恢复流程处理。
5. **记录选择**。在接口与数据明细按执行组记录契约来源、复用样例或新建记录 ID、已核对的前提及证据。接口不可得时说明具体缺口，转向可执行的 UI 分支。

### 2. 执行黑盒接口边界用例（首选内置发包器 `selftest api request`）
- 仅请求 `selftest/config.yaml` 中配置的 `env.api_base_url` 测试环境接口，严禁请求生产地址。
- **首选 `selftest api request` 直连发包**（不依赖浏览器；自动内存读 `selftest/auth/<role>.json` 拼 Cookie / Token、自动脱敏落盘精简证据、支持双层断言、自动记账与变量串联）：
  ```bash
  # 示例：创建写接口 + 双层断言 + 自动记账 + 捕获变量 + 落盘精简证据
  selftest api request \
    --run <runId> --round <R1> --case <SC-01> --label <SC-01_create> \
    --role <role> \
    --method POST --path /xxx/create \
    --body '{"name":"<runId>_测试数据"}' \
    --expect-http 200 --expect-json "code=200" \
    --record-table <主表> --record-id-path data.id --record-marker "<runId>_测试数据" \
    --capture entityId=data.id \
    --json

  # 示例：列表查询加 --filter-run-id（或 --pick）与业务字段断言（支持 #len>=N / #exists / #absent / #empty）
  selftest api request \
    --run <runId> --round <R1> --case <SC-02> --label <SC-02_list> \
    --role <role> --method GET --path /xxx/list \
    --filter-run-id --expect-http 200 --expect-json "code=200" --expect-json "data.items#len>=1" --json

  # 示例：匿名未登录拦截（不传 --role）或跨角色越权测试（推荐 --expect-denied 自动断言拒绝码 + data#empty）
  selftest api request \
    --run <runId> --round <R1> --case <SC-03> --label <SC-03_denied> \
    --role <other_role> --method GET --path /xxx/detail \
    --query "id={{var:entityId}}" \
    --expect-http 200 --expect-denied --expect-json "data.questions#absent" --json
  ```
- **正式验收 vs 探索请求硬规则**：在打开的轮次中，**所有正式验收请求必须传入 `--case <SC-xx>` 并附带具体业务字段 `--expect-json`（拒绝负例用 `--expect-denied`）**；未传 `--case` 的请求会被 CLI 自动标记为 `purpose: "explore"`，不作为正式验收证据。
- **仅在兜底时借浏览器发包**：若某接口强依赖前端 JS 运行时签名或内存态加密导致纯 HTTP 无法调用，才退回在浏览器会话中执行同源 `fetch`。
- 构造写操作请求体时，名称、备注等非受限文本字段**尽量带上 `runId` 前缀**。
- 涉及“失败后原数据不变”类校验（`ERR` / `RULE`），**操作前先通过 DBHub 拍快照**，失败后再次核对确认原数据完好未受损。
- 若返回 `sessionExpired: true`，暂停对应会话，按阶段 0 已授权范围恢复并重验，失败再请用户刷新对应角色登录态。

### 3. 写操作实时登记与后台 DB 只读对账（严禁攒到最后）
同一主键跨场景更新时保留原始创建归属。核对登记行、前后 DB 证据和轮内编号后，对已登记更新或手工异常用 `selftest record correct --run <id> --round R1 --table <表> --resolve-entry <序号> --reason "<依据与真实结果>"`。新增行必须先完整登记，结果不明时保持未决，禁止重放。

写入前核对共享对象及统计前态。声明 `--record-table` 和 `--record-id-path` 的新建请求会预登记意图，成功取得主键后自动核销。超时、缺少主键或结果不确定时保留 RECONCILE_REQUIRED，立即停止后续依赖写入，禁止重发。用本次业务标记只读核查，确认本次新增后以同一轮、表、场景执行 `record add` 并追加 `--resolve-entry <序号>`。序号来自回执或 `record list --round R1 --run <id> --json` 的 unregistered 原顺序（从 1 开始）。不得跳过待核对记录或删除旧行。

1. 主记录推荐通过 `selftest api request` 的 `--record-table` + `--record-id-path` 在写入成功当场自动登记；未自动登记的，拿到主记录 ID 后立刻调用：
   ```bash
   selftest record add \
     --run <runId> --round <R1> \
     --table <主表> --record-id <实际ID> \
     --case <SC-xx> --created-by "api:<METHOD /path>" \
     --marker "<字段含runId或null>" --json
   ```
2. 若启用了 DBHub（**严格限定在配置的 `database.source_id` 下，严禁查其他库**），顺外键查出所有子表/级联记录 ID 并逐条登记（填写 `--parent "<父表>:<父ID>"`）；共享聚合行等无法整行删除的副作用，立即用 `selftest record unregistered` 明文登记。
3. 按登记 ID 只读查库，核对真实落库值与 UI/接口展示一致；实际结果不符合已确认预期 `EXP-xxx` 统一记为「失败」（并在「预期来源」列注明 `EXP-xxx`），绝不擅自修改预期。
4. 所有接口精简证据 JSON 与 SQL 快照保存到 `<runDir>/evidence/<round>/`。

### 4. （可选，默认跳过）运行代码层已有单测
仅当 `selftest/config.yaml` 中 `backend.run_unit_tests: true` 且配置了代码仓库，或用户在闸门 1 显式要求时才执行：
- 使用 `backend.test_cmd` 运行受影响模块已有单测（若 Maven 出现私有依赖或 0 测试执行，先核对 IDEA `.idea/workspace.xml` 的 `userSettingsFile`、JDK 与 `skipTests` 配置，**绝不输出 `settings.xml` 中的认证凭据**）。
- 严禁修改任何业务代码或已有测试断言。
