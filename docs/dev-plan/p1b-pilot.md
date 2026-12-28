# P1b 本机项目资产与冷启动装配

目标是复用已经验证的操作方法，降低后续测试准备成本。产品预期仍由 PRD 与确认过的预期库提供。本文记录交付边界及首轮离线测量。

## 使用

显式调用 bootstrap、find、index 可离线建立或查阅目录。执行、预检概况和运行中沉淀默认关闭。启用时在原有 execution 下合并配置，保留已有 metrics。

```yaml
execution:
  assets: { enabled: true, capture: true }
```

```bash
selftest assets bootstrap --from-runs --dry-run --json
selftest assets bootstrap --from-runs --json
selftest assets find --api /task/add --json
selftest assets find --text 重练 --json
selftest assets index
```

- [阶段 0b 操作说明](../../skills/selftest/stages/00b-bootstrap.md) 涵盖捕获、按需加载、复用、证据和状态复核。明确允许扫描本地代码时再用 `--repo-scan`。源码导航只识别常见静态 Java Mapping 和 Vue 路由、菜单字面量，动态生成部分须人工补全。扫描到 14 分钟时停止，留出收尾余量。
- [造数](examples/p1b/fixtures/class.create.json)、[页面](examples/p1b/flows/tasks.open.json)、[知识](examples/p1b/knowledge/tasks.md)、[查询](examples/p1b/probes/tasks.rows.sql) 均为隔离模拟契约，禁止发往业务站点。JSON 使用 meta 和 steps，Markdown 首行 HTML 注释、SQL 首行双连字符注释中为含 meta 的 JSON。早期 YAML 属于规划草案。
- CLI 写入本机 selftest/assets。catalog.md 可重新生成。按类别、角色、参数和正文摘要去重。同名异内容不覆盖，检查 bootstrap-report.json 的 skipped。候选捕获与执行状态记录在当轮 asset-changes-Rn.json，普通 report render 汇总至“资产变更”。已有报告使用原有强制重渲染流程，timing-only 不更新正文。
- 历史抽取只接受可匹配同轮成功请求、成功断言、响应主键与登记来源的写入。请求体按顶层字段重建为 JSON 参数，输入新值时保留 JSON 类型。一次历史写入生成一个候选，跨请求关联由已验证批次的显式 step 引用保留。不得仅凭相等的数值推断父子关系。
- 原备忘仅自动提取导航路径。自由文本、真实姓名、登录互踢等须由 Agent 复核，敏感字段和模式拦截无法替代人工脱敏检查。SQL 只收带命名参数的受限 SELECT 子集，不连接数据库、不执行。写入未核销、网络中断或不明确的产品错误都不能提升验证状态。
- 页面匹配为零、静态 HTTP 404/405 且无业务码是契约变化信号，仍需核实登录状态、加载时机和业务前置条件。出现产品错误时按原流程提交缺陷，不能用资产状态代替用例结论。

## precision-teaching 离线试点

本次仅使用本地文件。repo_mode 为 none，未读业务源码及账号文件内容。8 个历史运行生成 4 份知识索引与 5 条候选，另整理一份学生列表业务导航。候选分别为创建班级、发布任务、重练、举一反三、保存讲解。重复预演新增 0 项。旧备忘保留并增加目录链接，原 config 和封存运行未改动。

独立模拟验证了新参数复用、主键关联、查询、隔离角色、登记、HTTP 路径消失和产品错误的区别。用本地 HTTP 服务与真实 agent-browser 验证打开页面、点击等待 200、截图、捕获、按 ID 复用和更新验证状态。没有通过真实业务写入验证上述候选。

下一轮沿用相同 PRD 与 20 分钟确认后预算。分开记录离线装配、确认前准备、确认后净耗时，统计命中、实际复用、回退、状态变化与独立断言。历史筛选问题单列同条件复测。相同覆盖和数据安全前提下评估净耗时下降 25% 及 Token 增幅不超过 30% 的目标。没有直接 Token 数据时保持未知。
