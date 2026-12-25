# 阶段 0b · 本机项目资产

资产只帮助找到入口、准备数据、复用操作。产品结论必须来自本轮 PRD 或已确认预期，以及本轮独立的实际证据。历史成功码仅用于核实配方本身。阶段 0b 不请求测试服、不连数据库、不读取登录态内容，也不替代阶段 0 的真实身份核验。

## 首次装配

- 仅在用户要求装配或项目已启用且尚无目录时执行。合计控制在 15 分钟内，耗时单列。先看 `selftest assets bootstrap --from-runs --dry-run --json`，确认没有误收项目外资料后去掉 `--dry-run`。独立盲测禁止历史资料时不要装配历史或读取历史资产。
- 仅在允许源码导航且 PRD 清单初稿已完成时追加 `--repo-scan`。纯黑盒模式自动跳过。标注“源码推断，仅供导航”，严禁用源码补写产品预期。
- 查阅 `selftest/assets/bootstrap-report.json` 和 `catalog.md`。核对同名冲突和遗漏，角色文件名可能只是历史别名。对照已授权的历史记录补充角色兼任、单位与互踢情况，未知项留待预检。原始备忘只自动抽取路径，其余按域整理成短条目。在不超过 200 行的 project-notes.md 保留关键约束及目录链接。
- 候选造数配方从具备成功步骤、接口证据和主键登记的历史请求提取，保留参数结构。检查角色、路径、成功条件、时基、共享副作用和级联。多次发布需独立评估，不能看到相同 ID 就推断依赖。补齐用途后执行 `selftest assets index`，不要改自动目录或手动提升状态。

## 规划与执行

1. 启用 `execution.assets.enabled` 后，按需要运行 `selftest assets find --text 任务 --json`，或换用 `--role student`、`--route /tasks`、`--api /tasks`。只加载相关文件。无匹配就正常探索。
2. 明确业务需要后可直接选 candidate 或 verified。stale 先核实并修复契约。不要为验证资产专门造业务数据。执行前核查实际目标、角色、写权限、清理范围和未对账写入。只用本轮新数据，不复用原主键和动态时间。
3. 示例使用占位业务名，按本轮替换。

```bash
selftest api batch --run <run> --round R1 --case SC-01 --asset class.create --params marker=<marker> --json
selftest exec act-seq --run <run> --round R1 --case SC-02 --role student --asset tasks.open --params tab=tasks --json
```

`meta.params` 中 json 参数必须是完整 JSON 值，字符串要保留双引号。string 和 id 用普通文本。勿传凭据。SQL 仅为模板，通过已授权的只读 DB 工具绑定本轮参数核对，绝不执行历史清理 SQL。批次中断按原登记与恢复规则核销，不盲目重放。

## 配方角色与就绪检查

- 先核对用户授权、当前登录身份、业务权限及成员关系。默认沿用步骤角色，`--role` 仅补缺。变更身份时先运行 `selftest api batch --run <run> --round R1 --case SC-01 --asset class.create --map-role teacher=teacher_a --params marker=<marker> --dry-run --json`。使用实际资产声明的角色及全部参数。预览仅静态检查和读取本地认证配置，不证明线上权限。核对每步 source、role、table 和 ready，闸门 1 通过后才能去掉 `--dry-run`。禁止合并不同身份或借角色绕过权限。映射执行不改变原配方状态。仅 `--file` 可配 `--label`。
- 建班后核实班级主键、成员身份及资格，发布后核实分卷与接收范围。可在批次中插入命名的 GET 检查，例如 `{"label":"members","ready":"members","method":"GET","role":"teacher","path":"/demo/classes/{{step:room.data.id}}","expectHttp":200,"expectJson":["code=200","data.memberIds#len=2"]}`。示例路径仅供模拟。按实际返回补充成员 ID 等断言，数量不足以证明身份。无合适接口时拆批，DBHub 只读核实并登记级联后再继续。
- 失败即停。核实账本和失败原因后用相同映射、参数与计划加 `--resume`，已登记写入跳过，ready 步骤重新读取，保留旧证据。不要通过更换标签、角色或参数绕过未核销记录。

## 运行中沉淀与复核

开启 `execution.assets.capture` 后，每轮最多新增 10 项。先筛除真实姓名、手机号、凭据、临时地址、历史 ID 和一次性定位。不能确定可脱敏就不保存。页面输入用参数，批次用显式 step 引用。下面各行分别用于对应类型，不要求全部执行。

```bash
selftest api batch --run <run> --round R1 --case SC-01 --file batch.json --label class-seed --params marker=<marker>
selftest assets capture --run <run> --round R1 --kind fixture --from-label class-seed --id class.create --note "按班级主键回读"
selftest assets capture --run <run> --round R1 --kind flow --file flow.json --role student --id tasks.open
selftest assets capture --run <run> --round R1 --kind probe --file check.sql --id tasks.rows --evidence rows.json
selftest assets capture --run <run> --round R1 --kind knowledge --file tips.md --id tasks.tips --evidence contract.json
selftest assets review --run <run> --round R1 --id tasks.rows --outcome verified --evidence rows.json
```

- 批次使用首次成功且全部登记的 label。页面使用本轮成功执行的原始 JSON 数组。SQL 仅收单条带 `:name` 占位的 SELECT。知识每次 2–5 行。证据路径相对当轮 evidence/R1。
- 未映射角色且全新成功执行的批次和成功的只读页面配方自动验证。含写入的页面在登记后用 `review --outcome verified --evidence <目录>/steps.json` 复核。成功回执不能替代独立业务断言和级联登记。
- 静态端点 HTTP 404/405 且无业务码、页面匹配数为零会触发失效判断。检查页面就绪与前置数据，其他确认的契约变化用 `review --outcome contract`。产品错误用 `review --outcome product` 保持状态并照常登记缺陷。两者都要附当轮证据。资产变更在报告闸门 2 审阅。
