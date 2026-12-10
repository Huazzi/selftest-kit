# 阶段 1：生成《自测清单》并确定调度（人工闸门 1）

**输入**：用户提供的 PRD/需求要点 + 本次分支 `git diff` + OpenAPI/相关表结构 + 本地已确认预期库（`selftest/expectations/`）。

## 操作步骤

### 1. 确定 runId 与轮次
- 首次自测该需求：
  ```bash
  selftest run start --slug <英文简称> --title "<需求名>" --json
  ```
  英文简称取分支名中的功能部分（如 `order-submit`）。目录创建后**永不改名**。
- 已有该需求目录：确认是同轮复跑，还是开新一轮（`selftest run next-round --run <runId> [--driver <driver>] --json`）。

### 2. 分析改动并确定调度（落实保守升档）
运行确定性 diff 分析（若 `selftest/config.yaml` 配置了 `project.repos`，CLI 会自动合并扫描后端与前端两个仓库的 diff）：
```bash
selftest dispatch analyze --json
```
结合 `git diff` 具体代码内容，按以下规则确定调度档位：

| 改动类型 | 默认起点 | 按需拉起 |
| --- | --- | --- |
| 纯后端逻辑（契约/返回结构不变） | 已有单测 + 针对 diff 补充用例 | DBHub（仅涉及落库时） |
| 接口新增或变更（入参/出参/状态码） | HTTP / REST Assured 接口用例 | DBHub 对账；返回字段有变化时至少加 1 条 UI 抽查 |
| 纯前端（无接口变更） | 浏览器 UI 自测 | 拦截接口响应比对；视觉仅限清单标有视觉项 |
| 全栈改动 | 先接口后 UI | 其余能力按需 |

**保守升档硬规则**：只要后端改动触及 DTO、VO、返回字段、枚举、权限注解或序列化格式（参考 `dispatch analyze` 的 `escalationMatchedFiles`），绝不能判为“纯后端”，必须至少加 1 条 UI 抽查；判不准时往上一档。

### 3. 检索并校验预期库
运行确定性失效检查：
```bash
selftest expect check [--req-version "<PRD版本>"] --json
```
- `reusableConfirmed` 中命中本次接口/页面/角色的条目：直接引用 `EXP-xxx`。
- `newlyInvalidated` 与 `alreadyNeedsReview` 的条目：列入 `charter.md` 的 **“需复核（needs_review）”**，在研发拍板前不得直接作为判定依据。
- 既无需求依据也无已确认预期的行为：标为 **“待确认”**，可以提议预期但不得私自判定。

### 4. 生成/更新 `charter.md` 并停在人工闸门 1
写入 `<runDir>/charter.md`，必须包含：
- 元信息（`runId`、目录、分支、环境）
- 调度区块（改动类型、判定依据、是否保守升档、默认起点、按需能力及浏览器驱动）
- 用例表（用例编号、层级、步骤要点、预期、**预期来源**、涉及能力、是否写操作）
- 需复核（`needs_review`）列表与待确认列表
- 轮次记录

**强制暂停（人工闸门 1）**：把清单摘要与待确认/需复核项清晰呈现给研发，明确询问是否确认清单并开始执行。**未获研发确认，不得进入阶段 2 或阶段 3。**
