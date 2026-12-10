# 浏览器驱动规范：`ego-browser`（ego lite 官方 Skill 委托模式）

当 `selftest/config.yaml` 中 `browser.driver: ego-browser`（或本轮 `--driver ego-browser`）时加载本规范。

## 1. 核心原则：直接委托本机随版本更新的官方 `ego-browser` Skill

本文件**不重复维护** `ego-browser` 的底层 API 手册，避免随 ego lite 升级而过期。

在执行任何浏览器操作前，**先加载本机官方 `ego-browser` Skill**：
1. 直接运行以下命令读取与当前本机 ego lite 版本完全匹配的完整使用指南：
   ```bash
   ego-browser skill
   ```
   （这也是 ego lite 随安装包自带的官方 `ego-browser/SKILL.md` 的唯一入口；若输出被截断、末尾缺少 `[ego-browser:skill] end of guide`，按官方提示重定向到临时文件分段读取。）
2. 所有 TaskSpace、Page、选择器、弹窗、文件上传/下载、`events()`、`cdp()`、`handOff()`、`finish()` 语法，**一律以 `ego-browser skill` 实时输出的官方指南为准**，切勿套用 Playwright 的方法名（如 `locator()`、`getByRole()`）。

## 2. Profile 指定与免折腾配置

- 只要用户已指定要使用的 Ego Lite Profile，即可直接使用该 Profile 开始自测（包括复用该 Profile 中已有的登录态）：
  1. 优先读取 `selftest/config.yaml` 中 `browser.roles.<role>.ego_profile_id` 或全局 `browser.ego.profile_id`；
  2. 若尚未配置、但用户在启动测试的 prompt 中明确告知了要使用的 Profile，直接替用户落盘配置再继续：
     ```bash
     selftest config set-ego-profile --profile "<profileId>" [--role <role>] [--set-driver]
     ```
  3. 首次创建本轮 TaskSpace 时传入该 `profileId`（具体参数写法以官方 `ego-browser` 指南及 `help("profiles")` 为准）；若配置了 `browser.ego.server_name`，调用命令时带上 `--ego-server-name=<server_name>`。

## 3. `selftest` 协议桥接约定（仅 5 条）

| 维度 | 与 `selftest` 流程的衔接要求 |
| --- | --- |
| **轮次与 TaskSpace** | 每一轮测试（如 `R1`）使用 1 个独立 TaskSpace，命名 `selftest-<runId>-<round>`，复用 `p1` 并尽量把同页连续稳定动作与末尾 `snapshot()` 合并在单次 `ego-browser nodejs` 调用中。遵守 `stages/03-ui.md` 四步节拍，等待请求及 `browser.loading_mask_selectors` 遮罩消失后再操作/断言。 |
| **测试目标环境** | 业务测试只针对 `selftest/config.yaml` 中配置的 `env.frontend_base_url` 与 `env.api_base_url`，严禁以生产地址为测试目标（允许正常 SSO 登录跳转与静态资源加载）。 |
| **证据与写操作登记** | `ego-browser nodejs` 不继承当前工作目录，所有截图（`screenshot({ path })`）、上传与下载路径**必须传绝对路径**，统一落盘到 `<runDir>/evidence/<round>/`。UI 触发后端写操作后，仍须立即调用 `selftest record add` 登记主表与级联子表 ID。 |
| **人机协同与收尾** | 遇到需人工完成的登录/SSO/验证码时，按官方指南调用 `handOff()` 暂停并说明原因，待用户完成后接管恢复。本轮全部验证与取证结束后，按官方指南在最后一条脚本调用 `finish({ keep: [] })` 关闭任务空间（报错或等待人工接管时不调用 `finish()`）。 |
| **统一度量口径** | 用 `selftest exec` 包装每条 `ego-browser` 命令（自动记录耗时、退出码与阶段分桶到 `step-log-R<n>.jsonl`）：<br>`selftest exec --run <runId> --round <R1> --phase <prep\|exec\|evidence\|recover> --driver ego-browser -- ego-browser nodejs -e '...'`<br>若用 heredoc 传多行脚本，也可在每次脚本后调用 `selftest run log-step --run <runId> --round <R1> --phase <phase> --driver ego-browser --action "<摘要>" --ok <true\|false> --duration-ms <ms>`。阶段 4 统一运行 `selftest run metrics --run <runId> --round <R1> --from-log`，即可与 `agent-browser`、`playwright-mcp` 在 `selftest run compare` 中同口径对比。 |
