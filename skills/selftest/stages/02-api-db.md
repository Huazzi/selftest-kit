# 阶段 2：黑盒接口边界验证与后台 DB 数据守卫

本阶段配合阶段 3（真实浏览器 UI 主战场）执行，聚焦两件最适合在外部接口与数据库层高效完成的事：
1. **外部黑盒接口补强**：高速覆盖 UI 上难以逐一构造的异常入参、权限越权、匿名拦截、并发冲突与边界规则（`RULE` / `ERR`）；
2. **幕后 DB 只读对账与写操作记账**：核实页面/接口操作已真实落库（防前端“假成功”），并实时登记写操作 ID 以生成安全清理 SQL。

> **关于代码层单测**：产品黑盒测试**默认不执行** `mvn test` / `vitest`。仅当 `selftest/config.yaml` 显式配置了 `backend.run_unit_tests: true` 或用户在人工闸门 1 明确要求加跑时，才按文末第 4 节执行。

## 操作步骤

阶段 2 与 3 共用一个时间预算，开始前按 [阶段 3 的节奏](03-ui.md) 记一次带 `--target-min` 的起点。
- **API-First 提速原则**：能通过真实业务接口完成的**批量造数**（建教辅/多状态任务/多格式文件/多引用样例）和**纯规则边界校验**（越权、匿名、字段校验、去重与排序响应），**优先使用 `selftest api request` 高速完成**，严禁为了造一批前置数据在浏览器里逐帧点击几十上百次。
- 先确认角色、测试库、目标数据归属、可见范围和关键关联；优先用已有受控样例，缺少时按真实契约一次准备供同组复用。写后立即查验并登记，不能为提速延迟记账。
- DB 失联时暂停依赖它的写入，核对在途写入，改做独立只读项或整理证据；恢复后重验探针和账本再继续。`selftest api request` 返回的 `pace` 水位进入 `core-only` / `report` 时立即按节奏收敛。

### 1. 零仓库 / 黑盒模式下的接口发现优先级
若本轮未绑定代码仓库（`repo_mode: none`）或不查阅源码，按以下优先级确定待测接口，**绝不瞎猜路径**：
1. 优先读取 `selftest/config.yaml` 中配置的 `backend.openapi_url`（若有）；
2. 其次在阶段 3 走真实浏览器 UI 流程时，从浏览器网络请求中观察并记录核心业务接口（保留 `host + path` 与请求结构，脱敏认证信息），再用 `selftest api request` 做异常输入/越权/并发边界验证；
3. 若两者皆不可得，则本轮仅执行真实浏览器 UI 测试，并在阶段 4 报告中明确标注 **「接口层未覆盖（纯 UI 黑盒模式）」**。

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

  # 示例：列表查询加 --filter-run-id（或 --pick），避免无关历史数据灌满证据
  selftest api request \
    --run <runId> --round <R1> --case <SC-02> --label <SC-02_list> \
    --role <role> --method GET --path /xxx/list \
    --filter-run-id --expect-http 200 --expect-json "code=200" --json

  # 示例：匿名未登录拦截（不传 --role）或跨角色越权测试（引用 {{var:entityId}}）
  selftest api request \
    --run <runId> --round <R1> --case <SC-03> --label <SC-03_denied> \
    --role <other_role> --method PUT --path /xxx/rename \
    --body '{"id":"{{var:entityId}}","name":"hack"}' \
    --expect-http 200 --expect-json "code=400" --json
  ```
- **仅在兜底时借浏览器发包**：若某接口强依赖前端 JS 运行时签名或内存态加密导致纯 HTTP 无法调用，才退回在浏览器会话中执行同源 `fetch`。
- 构造写操作请求体时，名称、备注等非受限文本字段**尽量带上 `runId` 前缀**。
- 涉及“失败后原数据不变”类校验（`ERR` / `RULE`），**操作前先通过 DBHub 拍快照**，失败后再次核对确认原数据完好未受损。
- 若返回 `sessionExpired: true`，暂停对应会话，按阶段 0 已授权范围恢复并重验，失败再请用户刷新对应角色登录态。

### 3. 写操作实时登记与后台 DB 只读对账（严禁攒到最后）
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
