# 账号和资源评估

[总览](README.md) · [调度与审核](parallel-execution.md#14-账号和其他资源核验) · [22 个场景样例](disband-class.plan.yaml)

本页定义评估器的输入、匹配和输出。人工确认、运行期占用和交接沿用并行协议。单 Agent 模式也要核对资源，场景内的身份冲突不会因为串行而消失。

## 1. 主 Agent 提交的两份材料

1B 提供每个场景组的需求，1C 把现有 [preflight](../../src/commands/preflight.ts) 和已经授权的真实角色核验结果转为资源快照。CLI 的评估动作只操作这两份本地材料。

| 记录 | 必填信息 | 约束 |
|---|---|---|
| 角色槽位 | slot、role、org、capabilities、phases | slot 表示参与者，role 表示身份类型，同一人跨阶段使用相同 slot |
| 关系 | sameUser、distinct、sameOrg、mustCoexist | 每项为槽位集合。分别表示同一用户、两两不同、同组织、同时在线。无依据不假设可兼任 |
| 业务资源 | key、kind、count、access、state、phases | access 取 read / write / exclusive，历史样例只读。确认可控的新建数据只作为执行计划，不提前创建 |
| 用户供给 | userKey、roleAliases、orgKeys、sessionPolicy、capabilities | 由当前环境和真实用户映射成本轮稳定代号。各能力单独记录状态、来源、条件、checkedAt |
| 其他供给 | key、kind、count、state、owner、access | 记录数据使用范围、终端、文件、服务、驱动及 DB 来源。授权边界不能由算法放宽 |

[样例](disband-class.plan.yaml) 用已绑定的角色名简写槽位。distinctTeachers、distinctStudents 表示同类型独立用户下限，simultaneousTeacherPages 表示必须保留的页面数。完整调度前展开成上述关系。一个人能同时担任老师和学生须由产品允许且会话可保持。两个角色的权限分别核验，不能从同一用户推导出角色间权限相同。

状态为 verified、unavailable 或 verifyAtExecution。根据明确授权和实际核验证据区分登录可用、页面可读、数据权限、写入能力、会话隔离与偏好共享。只显示入口不能证明可写。能力状态发生变化、凭据刷新、组织或环境改变、工作区恢复时复核相关项。历史记录只供选择探查路径。

## 2. 两轮匹配与重排

1. 合并 sameUser 约束，检查它与 distinct 是否相交。按组织、角色、归属和授权过滤候选。未经确认的跨账号访问直接排除。仅可在执行中验证的权限随绑定输出验证步骤和失败处理。
2. 在每一组内，先分配候选最少的槽位，平手按同时在线数量降序及 slot 名排序。尝试已核实且无需切换身份的用户。分配后检查独立人数、关系和每阶段同时占用。违反约束立即回退，遍历候选后仍无解则列出冲突约束。两个角色单独都有候选仍可能无法组合。
3. 在兼容绑定中按核心优先、依赖路径和预计完工时间安排多组，逐步尝试不同账号组合与时段。只有明确可并存的会话允许重叠。多个组同时写入同一账号偏好时优先统一偏好或错峰。不得为追求预计速度拆开需要同一前态的步骤。
4. 完整求解代价过高时限制搜索次数并记录 searched、cutoff 和 fallback。超限返回未确定，先尝试保守串行或人工可读的候选方案，不能直接声称缺少账号。单一独立人数约束缺口可由人数差精确计算。多约束同时缺失时只报告可证明的下限和缺失属性。
5. 对照原清单重新计算可覆盖的 SC、REQ、独立断言和时限。资源数量不足仅影响并行度时自动重排，否则返回用户选择项。每次重排保留已满足的约束和复用依据。

例如 W1 和 W2 都可用教师甲查阅列表，但 W1 必须保留原批阅位置，而 W2 需要改动该位置。即便浏览器隔离成功，仍须错峰。若 SC-20 需要三个不同的教师，两个实际用户无论如何错峰都不足。

## 3. 交付给计划和人审的结果

建议接口 `selftest parallel assess --run <id> --round R1 --file needs.json --resources inventory.json --json`。输出如下为简化片段。决策状态限 ready、adjusted、needsDecision、blocked。CLI 不自动请求新的凭据。

```json
{
  "status": "needsDecision",
  "idealWorkers": 3,
  "plannedWorkers": 2,
  "bindings": {"A": {"owner": "u2", "publisher": "u1"}},
  "changes": [{"groups":["A","B"],"reason":"account.u1.lastMark","action":"serialize"}],
  "gaps": [{"case":"SC-20","requirements":["REQ-03","REQ-13"],"needDistinct":3,"available":2,"options":["supply","defer","split"]}],
  "verifyAtExecution": [{"group":"A","capability":"publish","onFailure":"pause-and-rematch"}]
}
```

- ready 可生成待审计划。adjusted 必须说明调整原因及是否影响预算。needsDecision 暂停相关定稿，汇总一次征求意见，写入选择与依据。blocked 用于环境错误、目标不符等硬阻塞。
- 补充资源只通过授权认证流程处理。资源快照、调度日志、示例、聊天回执一律不含明文账号、凭据和真实用户 ID。关联映射留在本轮私有空间。
- 审核摘要覆盖目标环境、组织、角色能力、关键关系、资源归属、队列、待验步骤、已确认决定与约束，不包含无关时间戳。运行时比较资源事实，区别同等能力下的已授权错峰和需要重新审核的实质变更。

## 4. 验收

除 [T11～T16](parallel-execution.md#8-实施与验收) 外，测试以下边界。

- R01 两角色均可登录，分别在不同组织。sameOrg 匹配失败，报告缺少的组织关系。
- R02 同一人有两套角色文件。distinct 仍只有一个候选用户，不能分配为发布人与普通教师。
- R03 两组各有多个候选。第一组贪心占用了第二组唯一可用的教师。回退换人后两个组均可运行。
- R04 搜索预算耗尽或缺少写权限证据。前者报告不确定，后者标记待执行验证，均不得虚构核验结果。
- R05 独立终端或十人历史样例缺失。展示受影响断言与可先行部分，不自动降低覆盖分母。
