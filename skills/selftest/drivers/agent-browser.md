# 浏览器驱动规范：`agent-browser`（默认主力）

当 `selftest/config.yaml` 中 `browser.driver: agent-browser`（或本轮 `--driver agent-browser`）时加载本规范。

## 原语命令映射

| 抽象原语 | `agent-browser` 命令 / 实践 |
| --- | --- |
| `LOAD_AUTH(role)` | 读取 `config.yaml` 中 `browser.roles.<role>.state_file`：<br>`agent-browser state load <state_file>`<br>随后打开 `verify_url` 确认未命中 `expired_indicator`（如跳转 `/login`）。过期则立即停止并请研发重新登录保存（`agent-browser state save <state_file>`）。 |
| `NAVIGATE(url)` | 基于 `env.frontend_base_url` 打开目标页面：<br>`agent-browser open "<url>"`<br>`agent-browser snapshot -i`（获取带 `@e1`、`@e2` 的可交互无障碍树引用）。 |
| `INTERACT(step)` | 优先用无障碍树引用操作（`click @e3`、`fill @e5 "<runId>_测试数据"`、`select @e7 "..."`）。连续稳定步骤可用 `agent-browser batch` 减少对话轮数与 token 消耗；每次 DOM 重大变化后重新 `snapshot -i`。 |
| `ASSERT_DOM(expect)` | 通过 `snapshot -i` 或 `get text` / `is visible` 做机械核对。禁止仅靠肉眼臆测。 |
| `CHECK_HEALTH()` | 每次导航和关键提交后执行：<br>`agent-browser console`<br>`agent-browser errors`<br>必要时录制网络：`agent-browser network har start` / `stop <runDir>/evidence/<round>/<case>.har`。 |
| `CAPTURE_EVIDENCE(name, annotate)` | 关键结论与缺陷必留截图：<br>普通/视觉标注截图：`agent-browser screenshot --annotate <runDir>/evidence/<round>/<name>.png`<br>有基线页面的像素对比：`agent-browser diff screenshot --baseline <baseline.png> <runDir>/evidence/<round>/<name>-diff.png`。 |
| `RECORD_METRICS()` | 统计本次 UI 执行耗时、总步骤数、失败步骤数、登录态失效/重登次数，写入 `selftest run metrics --driver agent-browser ...`。 |

## 稳定性与防错铁律

1. **严格四步节拍**：`snapshot -i`（确认当前路由与可见元素）→ 执行操作 → 等待请求及 `browser.loading_mask_selectors` 遮罩消失 → 重新 `snapshot -i` 获取新 `@eN`。
2. **禁止盲猜与复用旧 `@ref`**：页面刷新、路由变化、搜索刷新、弹窗开关后，绝不复用旧 `@eN`；`wait --text` 与 `screenshot <selector>` 必须基于刚读取到的真实可见文本/选择器；截取弹窗时务必限定可见弹窗（避开 Arco/Element/AntD 中宽度为 0 的隐藏 `.modal`/`.dialog`）。
3. **多步执行强制失败即停**：在 shell 中串联命令时**必须使用 `set -euo pipefail` 或 `&&` 短路**，任一步失败立刻中止，绝不带着错路由继续执行后续点击或截图。
4. **按需快照**：仅在首次进页、路由跳转、弹窗开关、列表刷新或元素引用变化时 `snapshot -i`，避免无意义重复拍全页快照。
5. **写操作双保险**：表单提交触发后端创建后，立即查看网络响应或 DBHub 查出实际记录 ID 并执行 `selftest record add`。
6. **复杂登录兜底**：遇到 SSO/验证码时，不要硬试，请研发手工登录一次并执行 `agent-browser state save selftest/auth/<role>.json` 后再继续。
7. **会话失效与失败监控**：若出现登录态丢失或操作失败，如实记录失败原因与恢复方式，并计入 `authFailures` 和 `uiStepsFailed`，供第 1 周 `selftest run compare` 决策使用。
