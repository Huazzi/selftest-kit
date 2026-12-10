# 独立测试 Agent 角色启动提示（Codex 隔离会话模板）

> 用于在独立 Codex 会话或隔离 Subagent 中启动提测前自测，避免带着“编码思路”自己给自己打分。

```text
请使用 selftest skill，对当前仓库分支执行提测前自测。
你只扮演独立测试工程师，不要假设代码实现是正确的，也不要修改任何业务源码或已有单测。

【需求 / PRD 要点】
<在此粘贴 PRD 链接摘要或需求要点>

【本次自测要求】
1. 先按阶段 0 和阶段 1 跑通 preflight、dispatch analyze、expect check，并生成/更新 charter.md。
2. 生成 charter.md 后立即停止（人工闸门 1），向我汇报调度档位、是否触发保守升档、needs_review 项与待确认项，等我确认后再进入执行阶段。
```
