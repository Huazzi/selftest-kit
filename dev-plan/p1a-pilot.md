# P1a 首轮验证与使用说明

## 测量边界

仅使用本地临时页面、模拟服务及 precision-teaching 两轮原始证据的只读副本或内存投影。未请求业务测试服、未写数据库。未测模型 Token 和端到端提速。

| 已保存的分页对象 | 样本 | 原对象字节 | 投影字节 | 减少 |
| --- | ---: | ---: | ---: | ---: |
| 261225zpjf 学生任务 | 26 份，408 行 | 251435 | 29705 | 88.2% |
| 261224lnhd 背单词 | 3 份，9 行 | 4127 | 763 | 81.5% |

范围为 evidence/R1 下 JSON 的 response.body 中具有非空 list 且逐行存在主键的 data.pageVO（任务）和 data（单词）。逐页将原对象和摘要各用 JSON.stringify 序列化，按 UTF-8 字节累加。两组均保留 total、currentPage、pageSize。任务选 taskId、taskType、startTime、endTime，单词选 id、status、cycle、marked。逐行核对所选值和次序，未截断行。原证据本身可能已经过筛选。这是对已保存数据的比较，不能推算整轮回执或耗时改善。

额外通过 networkReceipt 复算 SC-07 四份周/月详情，读取 switchTime、分页总数及任务 ID 和开始时间。两种筛选刷新前上限均为 09:51:11，命中 0 条；刷新后均为 09:56:53，命中 8476。摘要保留了复核该缺陷所需的差异。

本地 agent-browser 实测打开临时列表、点击单一按钮等待 HTTP 200 和可见文本、截图。逐条 exec 的三次 JSON 回执合计 2124 B，act-seq 一次回执 155 B。此处只计 CLI 回执，未计输入、截图、模型二次读取或宿主包装。模拟测试另覆盖多匹配、空白页、登录跳转、未声明写接口及故障恢复。

## API 和 Network 摘要

以下路径、角色和断言应替换为当前项目已确认的业务契约。

```bash
selftest api request --run <id> --round R1 --role student --label tasks-a --case SC-07 --path /tasks --expect-http 200 --brief --pick data.total --rows data.list --fields id,startTime,endTime --max-items 30 --json
selftest exec --run <id> --round R1 --role student --brief --label network-list -- agent-browser network requests --filter /tasks
selftest exec --run <id> --round R1 --role student --brief --label network-detail --request-pick switchTime --pick data.total --rows data.list --fields id,startTime -- agent-browser network request <requestId>
```

默认行为保持不变。摘要模式下 API 断言仍针对原始响应，完整脱敏 JSON 留在证据文件。Network 列表仅展示最近记录，详情保留可用的 JSON 请求与响应正文，排除请求头、URL 查询串及非 JSON 正文。缺失数组会返回 missingArray。shown 小于 count 时不得据摘要证明全表无遗漏。行投影中缺字段和显式 null 均占用 null 槽位，missingFields 仅列缺字段的已展示行下标（从 0 起）。不要将凭据放进参数、路径、截图或标签。

## 串行 UI

```bash
selftest exec act-seq --run <id> --round R1 --role student --case SC-07 --file flow.json --params tab=tasks --screenshot-dir list-check --json
```

```json
[
  {"action":"open","target":"/{{param:tab}}","text":"任务列表"},
  {"action":"click","target":"#week","write":false,"waitApi":"/tasks","expectHttp":200},
  {"action":"expectText","text":"最近一周"},
  {"action":"screenshot"}
]
```

动作包括 open、click、fill、press、select、wait、expectText、screenshot。fill 和 select 另传 value；press 的 target 为按键。wait 可传 text 或 waitApi。需要验证本次新增请求时，将 waitApi 放在触发动作上。click/fill/select 用唯一可见 CSS，@eN 仅用于单步 act，交互步骤须显式标明 write:false 或提供 writeTable 和单一 waitApi。写入后只允许等待、检查文字和截图，必须先按 write.entry 核实并登记主键再继续交互。仅允许配置的前端源，正文为空时保守停止，纯画布等无文本页面请拆成单步。失败时提供结构化快照（角色和引用，不包含输入值）。截图目录是当轮证据下未占用的单级目录名。

## 跨角色批次

```bash
selftest api batch --run <id> --round R1 --file batch.json --params name=demo --json
```

```json
[
  {"label":"create","role":"teacher","path":"/tasks","body":{"name":"{{param:name}}"},"expectHttp":200,"expectJson":["code=200"],"recordTable":"tasks","recordIdPath":"data.id"},
  {"label":"read","role":"student","method":"GET","path":"/tasks/{{step:create.data.id}}","expectHttp":200,"expectJson":["code=200","data.id={{step:create.data.id}}"]}
]
```

每步可覆盖默认角色。完整字段引用保留 JSON 类型，嵌入字符串时仅支持标量。路径仅接受安全的服务相对路径，GET 不带 body 或写入登记。写步骤先落意图，随后记录发送、观察和主键登记。专用日志位于工作区 .vars 下，仅保存计划指纹、状态、账本序号及引用所需的脱敏字段。保持单 Agent 串行，不并发执行同一批次。

同一轮、同一计划和参数可追加 --resume。核对登记后跳过已完成写操作，已成功的 GET 使用上次结果。需要最新值时用新标签单独读取。未知写入停止并返回 RECONCILE_REQUIRED；只读核查后按原序号登记，不得自动重放。人工核销只证明主键，不能补造丢失的其他响应字段。已确认未写入而需重新提交时，在人工核销后单独规划剩余步骤。恢复状态不代替证据，仍须运行严格核证。
