# Flow 页面动作与浏览器往返优化

[总览](README.md) · [公共格式](asset-management.md) · [进入批阅的示例](examples/teacher-grading.flow.yaml)

目标是一次 Agent 决策驱动一段可预测操作。首次探索时也可以使用一次性 Flow，先通过静态校验和当前组的授权检查，执行完成后再决定是否提取候选资产。保留真实交互、独立断言和证据。首次试点使用 agent-browser。

## 1. 命令与操作定义

拟新增 `selftest flow lint --file <yaml> --json`、`selftest flow run --ref <id@version> --context <file> --inputs <file> --json`、`selftest flow resume --checkpoint <ref> --context <file> --json`。一次性动作使用 run --file，与 --ref 互斥，禁止借此执行 candidate 或 stale 资产的未授权副作用。默认 summary 输出。诊断时用 --detail step 指定单步查看脱敏证据和失败附近的局部快照。

步骤必填 id、action、role，控制块从所在角色继承 role。page 可选，限当前尝试同角色保存的页面句柄。target 为唯一语义定位条件，包含可选 within 范围以及 button、label、text 或已登记的业务定位键之一。matches 默认 1。需要匹配多项时使用有界 each，禁止遇到歧义取第一项。

| action | 参数 | 规则 |
|---|---|---|
| open | route、wait | 目标必须在配置的前端路径范围内，确认登录和目标页面，禁止任意 URL |
| click / fill / press | target、wait，填写需 value，按键需 key | 使用当前可见、可交互的唯一元素。可能保存数据的动作必须附 mutation 和请求或后态验证 |
| wait / expect | wait | wait 用作就绪条件，expect 或绑定的产品断言用于判定。二者失败需区分 |
| read | target、capture | 读取允许的 text、state 或业务属性，类型检查后写入局部变量 |
| pinPage / restorePage | pinPage 使用 capture 记录 page，restorePage 使用 page | 保留真实浏览器页面。恢复时确认身份、标签页和文档是否仍是原实例 |
| screenshot / snapshot | evidence、可选 target | 采集指定范围或页面证据，不把大块内容直接送回模型 |
| if | condition、then、可选 else | condition 只允许变量等值、已知标志或可见性。分支均静态校验。选择分支不能跳过必验断言 |
| each | items、as、maxItems、steps | 遍历有界输入列表，首版建议上限 10，禁止递归。每次迭代单独记录证据及操作 ID |
| checkpoint | reason、requiredEvidence | 遇到画布、上传、多因素验证或不能稳定表达的页面操作时交回 Agent |

wait 可组合 visible、hidden、request、stableMs、timeoutMs。同一节点上的条件全部满足才成功。request 使用 method、path、http、code 及可选字段条件。mutation 指向受控表和 ID 或已登记的新建策略，自动保存、失焦和按键保存也纳入。evidence 可选 request、screenshot、snapshot。字段和分支引用遵循[公共协议](asset-management.md#1-文件和公共协议)。首版建议最多两层控制块，每次展开不超过 50 步，超限在执行前拆分。

控制块采用结构化条件，禁止字符串求值。下例在目标筛选区已收起时展开，再依次读取已声明列表中的可见条目。condition 支持 visible、hidden 或 equals 两个同类型标量比较。items 必须为已校验的列表，迭代变量只在当前循环可用。每次读取用迭代序号区分，默认只产生局部输出。

```yaml
- id: expand
  action: if
  role: owner
  condition: {visible: 展开筛选}
  then:
    - id: show
      action: click
      target: {button: 展开筛选}
      wait: {visible: 筛选条件}
- id: inspect
  action: each
  role: owner
  items: "{{input.labels}}"
  as: label
  maxItems: 5
  steps:
    - id: title
      action: read
      target: {text: "{{item.label}}"}
      capture: {title: text}
```

## 2. 一段 Flow 如何运行

1. 校验角色、资源和本次流程预算。按角色打开隔离会话，验证业务页面和真实身份。初次读取限定在目标区域的交互快照。每步重新从当前页面解析语义定位，临时引用只在该页面版本有效。
2. 简单点击或输入优先用 [role-browser](../../src/core/role-browser.ts) 的 act 完成动作、等待遮罩、文本和新接口。无下游定位需求时不取完整快照。已知不会重绘、不含写入、无中间分支和断言的序列才能用 batch，并在首个错误处停止。重绘后不可复用批次前的引用。
3. 复杂条件由执行器扩展检查。动作前记录网络请求边界与页面状态。关联本次动作之后、当前标签页、目标方法、路径和业务 ID 的请求。HTTP 200 仍须检查业务码。旧缓存记录、轮询和其他标签页的请求不作证据。
4. 对纯本地切题或缓存变化等待目标选中态和内容变化。对异步保存记录触发动作和最终请求，检查保存完成后持久化状态。预期拒绝时检查拒绝码、反馈、控制项关闭与原数据。不能因出现一个正确响应就提前判定整段通过。
5. 对退出动画、遮罩和短暂提示分别采集事件和稳定页面。hidden 要求目标先在正确页面出现过，配合正向可见标志验证，防止空白页、跳登录页或页面崩溃误判成功。
6. 一步出现未知写入、契约不符或与预期冲突时停止后续依赖操作。保留失败现场并将可独立的核验任务交还调度器。写入与即时记账规定见 [Fixture](fixture-engine.md#3-写入中断与恢复)。

等待共用单步截止时间。建议普通步骤 5 秒，长操作显式配置，首版上限 30 秒，与剩余组预算取较小值。预算不够时不要开启新的写入。命令和遮罩等待都消耗同一预算，禁止多个全额超时串联。只读定位失效允许刷新一次局部快照，不刷新必须保留的旧页，不重复点击可能已提交的按钮。

## 3. 快照压缩、回执和接管

- 成功时只返回已完成的步骤范围、断言结果、业务输出、耗时及相对证据路径。内部快照优先截取目标容器，折叠重复列表和不变导航，标记 omittedCount、truncated 和 pageRevision。比较差量仅在同一标签页同一基线下进行。
- 失败时返回失败步骤、预期、实际、候选元素数量、页面身份、关键控件附近的上下文以及请求摘要。建议成功摘要最多 2 KiB，失败摘要最多 8 KiB，按字段截断并保留完整证据引用。断言判定在裁剪前完成，截图、关键反馈和持久化结果独立留证。
- health 检查按现有驱动约定保留。凭据、原始请求头和账号不进入返回值。需要更多上下文时按证据引用获取已脱敏的单步材料，避免反复发送全页。
- 检查点绑定步骤、迭代索引、已执行分支、资产摘要、角色、页面代次、未决操作及证据。恢复时核对页面前态。无法恢复原页则记录缺口或用新数据重新构造场景。已确认产品失败保留原结论，不自动改定位或改断言让结果通过。

返回示例为控制信息，未展示真实测试数据。

```json
{
  "status": "needsAgent",
  "step": "enter",
  "reason": "AMBIGUOUS_TARGET",
  "matches": 2,
  "completed": ["list"],
  "writeSent": false,
  "checkpoint": "flow-03",
  "evidence": ["enter-scope.txt"],
  "nextAction": "inspectScope"
}
```

## 4. 落点和验收

新增 `src/core/flow-engine.ts`、`flow-target.ts` 与 `src/commands/flow.ts`。统一调用已有驱动封装，复用角色会话和 step-log。记录 Agent 调用次数、底层浏览器动作数、快照次数及传回字节数，不能把多步合一命令后声称页面动作消失。

- B01 进入任务列表、定位、点击、等待和留证只需一次正常 Flow 调用。独立快照及模型可见字节数低于相同手动路径。
- B02 重复同名卡片、未授权重定向、空白页面均停在正确步骤，不误点或通过。
- B03 本地切题无新接口时走状态等待。异步保存延迟、旧请求和其他标签页的同路径请求不会造成误判。
- B04 业务拒绝后关闭动画期间仍显示临时分数，以稳定状态判定。若控件仍可操作，保留失败及数据库原值证据。
- B05 条件分支未执行的断言不计通过，循环超限在写前拦截，页面代次变更或未知写入不得盲目重试。
- B06 裁剪回执后仍能从原证据复核全部判定。敏感值不进入模型可见的成功摘要、失败摘要和检查点。
