# 浏览器驱动规范：`agent-browser`（默认主力）

当 `selftest/config.yaml` 中 `browser.driver: agent-browser`（或本轮 `--driver agent-browser`）时加载本规范。

## 批量定位与健康证据

- `selftest exec act-seq` 的 click、fill、select 使用稳定 CSS。整个页面必须恰好匹配一个元素且该元素可见，隐藏副本也计入总数。页面动态变化时用单步 act 加新快照的 @eN。批次会在运行前拒绝 @ 引用。
- 若已用 `get count '#week'` 探测，检查输出值恰为 1，返回码为零只说明查询成功。0、多匹配、隐藏或结果不明时先停下重新定位。出现弹窗或日期控件时核对选中的实际值再提交，避免新旧值拼接。
- 需要可引用的错误计数时使用 `selftest exec --run <id> --round R1 --role <role> --brief --label sc01-errors -- agent-browser errors`。也可换新标签查询 console。引用 evidencePath 指向的 JSON，含命令、角色、时间、退出码、去掉首尾空白后的 JSON 字节数和条数。console 统计全部消息。非零时另查脱敏明细。空文件、失败或无法解析的输出不能证明零错误。

## 原语命令映射

有登录态的角色统一用 `selftest exec --run <id> --round R1 --role <role> -- agent-browser <命令>`。下表省略包装前缀。CLI 按 run、轮次和角色隔离命名会话，每条指令都传同一份 `--state`，不要混用默认会话或 `state load`。首次登录未生成文件时先按预检授权单独保存。

| 抽象原语 | `agent-browser` 命令 / 实践 |
| --- | --- |
| `LOAD_AUTH(role)` | `selftest exec --run <id> --round R1 --phase recover --role <role> -- agent-browser verify "<角色页面特有可见文本>"`。验证配置的具体 `verify_url`、过期标志及文本后，用同一前缀执行 `snapshot -i` 核实账号、身份、单位。更换状态文件或需重新加载时先在该角色会话执行 `close` 再 `verify`。失败停止该角色操作，核对在途写入，禁止盲重放。 |
| `NAVIGATE(url)` | 基于 `env.frontend_base_url` 打开目标页面：<br>`agent-browser open "<url>"`<br>`agent-browser snapshot -i`（获取带 `@e1`、`@e2` 的可交互无障碍树引用）。 |
| `INTERACT(step)` | 单步用最新无障碍树引用操作（`click @e3`、`fill @e5 "<runId>_测试数据"`、`select @e7 "..."`）。连续确定性步骤优先用 `selftest exec --run <id> --round R1 --role <role> -- agent-browser batch "open <url>" "wait --text ..." "screenshot <path>"`（CLI 自动附加 `--bail` 失败即停并强制角色隔离，也支持 stdin JSON 管道），减少对话往返；每次 DOM 重大变化后重新 `snapshot -i`。 |
| `ACT(verb, target)` | **推荐首选**：`selftest exec --run <id> --round R1 --role <role> -- agent-browser act <click\|fill\|press\|open> <target> [value] [--wait-api "<接口片段>"] [--expect-http 200] [--text "<可见文本>"] [--screenshot <path>] [--no-snapshot]`。操作前自动记录网络请求基线（不清空历史），执行操作后**仅等待本次新产生的目标请求完成**（缺失状态码算未完成、4xx/5xx 直接报错），再清加载遮罩、截图并默认输出最新 `snapshot -i`，1 次调用替代 4–5 次往返。 |
| `WAIT_READY([text], [api])` | 单独等待页面就绪时使用 `selftest exec --run <id> --round R1 --role <role> -- agent-browser wait-ready [--wait-api "<接口路径片段>"] [--since-count <n> \| --after-id <reqId>] [--allow-http-error] [--text "<可见文本>"] [--timeout-ms 12000]`：严格要求目标请求存在有效 HTTP 状态码且非 4xx/5xx，再清除 `browser.loading_mask_selectors` 并校验未命中 `expired_indicator`。 |
| `ASSERT_DOM(expect)` | 通过 `snapshot -i` 或 `get text` / `is visible` 做机械核对。禁止仅靠肉眼臆测。 |
| `CHECK_HEALTH()` | 每次导航和关键提交后执行：<br>`agent-browser console`<br>`agent-browser errors`<br>必要时录制网络：`agent-browser network har start` / `stop <runDir>/evidence/<round>/<case>.har`。 |
| `DISCOVER_API()` | 在目标页面完成一次查询后，同一包装前缀执行 `agent-browser discover`，从该会话已观察的请求中提取配置服务下的候选方法和相对路径。动态段需核实，命令不发送业务请求。 |
| `CAPTURE_EVIDENCE(name, annotate)` | 关键结论与缺陷必留截图：<br>普通/视觉标注截图：`agent-browser screenshot --annotate <runDir>/evidence/<round>/<name>.png`<br>有基线页面的像素对比：`agent-browser diff screenshot --baseline <baseline.png> <runDir>/evidence/<round>/<name>-diff.png`。 |
| `RECORD_METRICS()` | 统计本次 UI 执行耗时、总步骤数、失败步骤数、登录态失效/重登次数，写入 `selftest run metrics --driver agent-browser ...`。 |

## 稳定性与防错铁律

1. **严格四步节拍**：`snapshot -i`（确认当前路由与可见元素）→ 执行操作 → 等待请求及 `browser.loading_mask_selectors` 遮罩消失 → 重新 `snapshot -i` 获取新 `@eN`。
2. **禁止盲猜与复用旧 `@ref`**：页面刷新、路由变化、搜索刷新、弹窗开关后，绝不复用旧 `@eN`；`wait --text` 与 `screenshot <selector>` 必须基于刚读取到的真实可见文本/选择器；截取弹窗时务必限定可见弹窗（避开 Arco/Element/AntD 中宽度为 0 的隐藏 `.modal`/`.dialog`）。
3. **多步执行强制失败即停**：在 shell 中串联命令时**必须使用 `set -euo pipefail` 或 `&&` 短路**，任一步失败立刻中止，绝不带着错路由继续执行后续点击或截图。
4. **按需快照**：仅在首次进页、路由跳转、弹窗开关、列表刷新或元素引用变化时 `snapshot -i`，避免无意义重复拍全页快照。
5. **写操作双保险**：表单提交触发后端创建后，立即查看网络响应或 DBHub 查出实际记录 ID 并执行 `selftest record add`（多条或级联子表优先用 `selftest record add-batch` 一次登记）。
6. **复杂登录兜底**：遇到 SSO/验证码时，不要硬试，请研发手工登录一次并执行 `agent-browser state save selftest/auth/<role>.json` 后再继续。
7. **会话失效与失败监控**：若出现登录态丢失或操作失败，如实记录失败原因与恢复方式，并计入 `authFailures` 和 `uiStepsFailed`，供第 1 周 `selftest run compare` 决策使用。
