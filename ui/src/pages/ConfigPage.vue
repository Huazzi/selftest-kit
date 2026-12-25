<template>
  <div class="config-scroll">
    <div class="config-wrap">
      <div class="config-header">
        <div>
          <h1 class="page-h1">项目配置与环境体检</h1>
          <p class="config-sub">
            配置文件：<code class="mono">{{ configPathDisplay }}</code> ·
            <span :class="isDirty ? 'st-warn' : 'st-pass'">
              {{ isDirty ? "存在未保存修改" : configExists ? "已同步磁盘" : "新建默认配置" }}
            </span>
          </p>
        </div>

        <div class="config-actions">
          <button
            type="button"
            class="btn btn-ghost"
            :disabled="!isDirty || saving"
            @click="resetForm"
          >
            撤销修改
          </button>
          <button
            type="button"
            class="btn btn-primary"
            :disabled="(!isDirty && configExists) || saving"
            @click="handleSave"
          >
            {{ saving ? "保存中..." : "保存配置" }}
          </button>
        </div>
      </div>

      <div v-if="saveError" class="save-error-banner">
        <strong>保存失败：</strong>{{ saveError }}
        <ul v-if="validationIssues.length > 0">
          <li v-for="(iss, i) in validationIssues" :key="i" class="mono">
            {{ iss.path }}：{{ iss.message }}
          </li>
        </ul>
      </div>

      <div v-if="loading || !form" class="config-loading">加载配置中...</div>

      <!-- Fluid 2-Column Asymmetric Architectural Grid (Zero White Void) -->
      <div v-else class="config-grid">
        <!-- Left Continuous Document Sheet -->
        <div class="config-sheet">
          <!-- Project & Repositories -->
          <section class="config-sec">
            <h2 class="config-sec-title">项目与代码仓库</h2>
            <div class="form-grid">
              <div class="form-field">
                <label class="field-label" for="cfgProj">项目名称</label>
                <input id="cfgProj" v-model="form.project.name" class="input" />
              </div>

              <div class="form-field">
                <label class="field-label" for="cfgBase">默认对比基线分支</label>
                <input id="cfgBase" v-model="form.project.base_branch" class="input mono" />
              </div>

              <div class="form-field full">
                <span class="field-label">仓库组织模式</span>
                <div>
                  <div class="segmented" role="group" aria-label="仓库组织模式">
                    <button
                      type="button"
                      class="segmented-item"
                      :aria-pressed="repoMode === 'single'"
                      @click="setRepoMode('single')"
                    >
                      单仓库
                    </button>
                    <button
                      type="button"
                      class="segmented-item"
                      :aria-pressed="repoMode === 'multi'"
                      @click="setRepoMode('multi')"
                    >
                      前后端双仓库
                    </button>
                    <button
                      type="button"
                      class="segmented-item"
                      :aria-pressed="repoMode === 'none'"
                      @click="setRepoMode('none')"
                    >
                      纯黑盒（无本地仓）
                    </button>
                  </div>
                </div>
                <span class="field-hint">
                  纯黑盒模式无需配置本地代码仓库，直接基于 PRD 与测试环境执行验证。
                </span>
              </div>

              <template v-if="repoMode === 'multi'">
                <div class="form-field">
                  <label class="field-label" for="cfgBackend">后端仓库路径</label>
                  <input
                    id="cfgBackend"
                    v-model="backendRepoPath"
                    class="input mono"
                    placeholder="../project-backend"
                    @blur="probeSideRepo('backend', backendRepoPath)"
                  />
                  <span v-if="repoProbes.backend" class="field-hint" :class="repoProbes.backend.exists ? 'st-pass' : 'st-fail'">
                    {{ repoProbes.backend.exists ? `有效目录 · ${repoProbes.backend.branch || "非 Git"}` : "路径不存在" }}
                  </span>
                </div>

                <div class="form-field">
                  <label class="field-label" for="cfgFrontend">前端仓库路径</label>
                  <input
                    id="cfgFrontend"
                    v-model="frontendRepoPath"
                    class="input mono"
                    placeholder="../project-frontend"
                    @blur="probeSideRepo('frontend', frontendRepoPath)"
                  />
                  <span v-if="repoProbes.frontend" class="field-hint" :class="repoProbes.frontend.exists ? 'st-pass' : 'st-fail'">
                    {{ repoProbes.frontend.exists ? `有效目录 · ${repoProbes.frontend.branch || "非 Git"}` : "路径不存在" }}
                  </span>
                </div>
              </template>

              <div class="form-field full">
                <label class="field-label" for="cfgWs">工作区目录</label>
                <input id="cfgWs" v-model="form.project.workspace_root" class="input mono" />
                <span class="field-hint">默认 ./selftest，自动忽略不进 git；也可配置为仓外路径防止清理命令误删。</span>
              </div>
            </div>
          </section>

          <!-- Target Test Environment -->
          <section class="config-sec">
            <h2 class="config-sec-title">测试目标环境</h2>
            <div class="form-grid">
              <div class="form-field">
                <label class="field-label" for="cfgFeUrl">前端页面地址</label>
                <input
                  id="cfgFeUrl"
                  v-model="form.env.frontend_base_url"
                  class="input mono"
                  placeholder="https://test-app.example.com"
                />
              </div>

              <div class="form-field">
                <label class="field-label" for="cfgApiUrl">后端接口基址</label>
                <input
                  id="cfgApiUrl"
                  v-model="form.env.api_base_url"
                  class="input mono"
                  placeholder="https://test-app.example.com/api/v1"
                />
              </div>

              <div class="form-field full">
                <label class="field-label" for="cfgHealth">服务探活地址（可选）</label>
                <input
                  id="cfgHealth"
                  v-model="form.env.health_check_url"
                  class="input mono"
                  placeholder="https://test-app.example.com/actuator/health"
                />
                <span class="field-hint st-warn">仅限测试环境地址，严禁填写生产域名。</span>
              </div>
            </div>
          </section>

          <!-- Database Read-Only Reconciliation -->
          <section class="config-sec">
            <div class="sec-inline-head">
              <h2 class="config-sec-title" style="margin: 0">数据库只读对账</h2>
              <label class="inline-switch">
                <input v-model="form.database.enabled" type="checkbox" />
                <span>启用只读对账</span>
              </label>
            </div>

            <div v-if="form.database.enabled" class="form-grid" style="margin-top: 18px">
              <div class="form-field">
                <label class="field-label" for="cfgDbId">目标测试库标识（source_id）</label>
                <input
                  id="cfgDbId"
                  v-model="form.database.source_id"
                  class="input mono"
                  placeholder="precision_test"
                />
                <span class="field-hint">
                  锁定允许查询的测试库，防误连生产。
                  <template v-if="dbhubHints.sourceIds.length > 0">
                    本机候选：{{ dbhubHints.sourceIds.join(", ") }}
                  </template>
                </span>
              </div>

              <div class="form-field">
                <label class="field-label" for="cfgMcp">Codex MCP 别名</label>
                <input id="cfgMcp" v-model="form.database.mcp_server" class="input mono" />
              </div>

              <div class="form-field full">
                <label class="field-label" for="cfgOrder">兜底删表顺序（可选，逗号分隔）</label>
                <input
                  id="cfgOrder"
                  v-model="cleanupOrderText"
                  class="input mono"
                  placeholder="child_table, parent_table"
                />
              </div>
            </div>
          </section>

          <!-- Browser & Roles -->
          <section class="config-sec">
            <div class="sec-inline-head">
              <h2 class="config-sec-title" style="margin: 0">浏览器与测试角色</h2>
              <label class="inline-switch">
                <input v-model="form.browser.enabled" type="checkbox" />
                <span>启用页面 UI 测试</span>
              </label>
            </div>

            <div v-if="form.browser.enabled" class="form-grid" style="margin-top: 18px">
              <div class="form-field full">
                <span class="field-label">默认浏览器驱动</span>
                <div>
                  <div class="segmented" role="group" aria-label="默认浏览器驱动">
                    <button
                      v-for="drv in driverOptions"
                      :key="drv.id"
                      type="button"
                      class="segmented-item"
                      :aria-pressed="form.browser.driver === drv.id"
                      @click="form.browser.driver = drv.id"
                    >
                      {{ drv.id }}
                    </button>
                  </div>
                </div>
                <span class="field-hint">
                  {{ driverOptions.find((d) => d.id === form?.browser.driver)?.desc }}
                </span>
              </div>

              <div class="form-field full">
                <label class="field-label" for="cfgMask">加载遮罩选择器（逗号分隔）</label>
                <input
                  id="cfgMask"
                  v-model="loadingMasksText"
                  class="input mono"
                  placeholder=".arco-spin-mask, .el-loading-mask"
                />
              </div>

              <div class="form-field full">
                <div class="sec-inline-head">
                  <span class="field-label">测试角色登录态（仅存文件路径，不存密码）</span>
                  <button type="button" class="btn-accent-text" @click="addRole">+ 添加角色</button>
                </div>

                <div v-if="roleRows.length === 0" class="field-hint">
                  尚未配置角色。如只需匿名验证可留空。
                </div>

                <div v-else class="roles-list">
                  <div v-for="(r, idx) in roleRows" :key="idx" class="role-row">
                    <div class="role-row-grid">
                      <input v-model="r.name" class="input mono" placeholder="角色别名，如 teacher_a" />
                      <input v-model="r.state_file" class="input mono" placeholder="./selftest/auth/teacher_a.json" />
                      <input v-model="r.verify_url" class="input mono" placeholder="鉴权验证路径，如 /front/teacher" />
                      <button type="button" class="btn btn-ghost" @click="removeRole(idx)">移除</button>
                    </div>
                    <span v-if="roleAuthStatus[r.name]" class="field-hint" :class="roleAuthStatus[r.name]?.exists ? 'st-pass' : 'st-warn'">
                      {{ roleAuthStatus[r.name]?.exists ? "本机登录态文件已就绪" : "本机尚未生成登录态文件（执行预检时可按指引登录）" }}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <!-- Collapsible Advanced Rules -->
          <section ref="backendSectionEl" class="config-sec">
            <details :open="showBackendAdvanced" @toggle="showBackendAdvanced = ($event.target as HTMLDetailsElement).open">
              <summary class="advanced-summary">
                <span class="config-sec-title" style="margin: 0">后端单测与高级规则</span>
                <span class="field-hint">默认保持关闭与推荐值</span>
              </summary>

              <div class="form-grid" style="margin-top: 18px">
                <div class="form-field full">
                  <label class="inline-switch">
                    <input v-model="form.backend.run_unit_tests" type="checkbox" />
                    <span>将已有单测纳入默认自测主流程（默认关闭，推荐聚焦黑盒验证）</span>
                  </label>
                </div>

                <div class="form-field">
                  <label class="field-label" for="cfgTestCmd">单测命令（可选）</label>
                  <input id="cfgTestCmd" v-model="form.backend.test_cmd" class="input mono" placeholder="mvn test" />
                </div>

                <div class="form-field">
                  <label class="field-label" for="cfgOpenApi">OpenAPI 地址（可选）</label>
                  <input id="cfgOpenApi" v-model="form.backend.openapi_url" class="input mono" placeholder="http://localhost:8080/v3/api-docs" />
                </div>

                <div class="form-field full">
                  <label class="field-label" for="cfgEsc">保守升档路径规则（逗号分隔 glob）</label>
                  <input id="cfgEsc" v-model="escalationGlobsText" class="input mono" />
                </div>
              </div>
            </details>
          </section>
        </div>

        <!-- Right Sticky Diagnostic Rail (360px, 50/50 Segmented + Single Primary CTA) -->
        <aside class="diag-rail" aria-label="环境体检与项目预检">
          <div class="diag-top">
            <h2 class="diag-title">环境体检与项目预检</h2>

            <div class="segmented segmented-full" role="group" aria-label="检查模式">
              <button
                type="button"
                class="segmented-item"
                :aria-pressed="diagTab === 'doctor'"
                @click="diagTab = 'doctor'"
              >
                本机体检
              </button>
              <button
                type="button"
                class="segmented-item"
                :aria-pressed="diagTab === 'preflight'"
                @click="diagTab = 'preflight'"
              >
                项目预检
              </button>
            </div>

            <div v-if="diagTab === 'preflight'" class="diag-checks-row">
              <label><input v-model="preflightCaps.api" type="checkbox" /> 接口 / 构建</label>
              <label><input v-model="preflightCaps.db" type="checkbox" /> 数据库</label>
              <label><input v-model="preflightCaps.ui" type="checkbox" /> 页面 UI</label>
              <label><input v-model="preflightSkipHttp" type="checkbox" /> 跳过在线探活</label>
            </div>

            <p v-if="isDirty && diagTab === 'preflight'" class="field-hint st-warn" style="margin: 0">
              当前有未保存修改，预检按磁盘已保存配置执行。
            </p>

            <button
              type="button"
              class="btn btn-primary"
              :disabled="diagTab === 'doctor' ? runningDoctor : runningPreflight"
              @click="diagTab === 'doctor' ? handleRunDoctor(true) : handleRunPreflight()"
            >
              <span
                v-if="diagTab === 'doctor' ? showDoctorSpinner : showPreflightSpinner"
                class="spinner"
                aria-hidden="true"
              ></span>
              <span>{{ diagTab === "doctor" ? "运行本机体检" : "运行项目预检" }}</span>
            </button>

            <div v-if="activeDiagMeta" class="diag-meta mono">
              {{ activeDiagMeta }}
            </div>
          </div>

          <div ref="diagResultsEl" class="diag-list">
            <template v-if="activeChecks.length === 0">
              <div class="diag-empty">
                {{ diagTab === "preflight" ? "点击上方按钮运行当前项目预检。" : "正在检测本机工具链..." }}
              </div>
            </template>

            <div
              v-for="c in activeChecks"
              :key="c.name"
              class="diag-row"
            >
              <div class="diag-row-head">
                <span class="diag-key mono" :title="c.name">{{ c.name }}</span>
                <span :class="!c.ok ? 'st-fail' : c.warning ? 'st-warn' : 'st-pass'">
                  {{ !c.ok ? "阻塞" : c.warning ? "提示" : "通过" }}
                </span>
              </div>
              <p class="diag-detail">{{ c.detail }}</p>
              <div v-if="extractCommand(c.detail)" class="diag-row-action">
                <button
                  type="button"
                  class="btn-accent-text mono"
                  style="padding-left: 0"
                  @click="copyCmd(extractCommand(c.detail)!)"
                >
                  复制：{{ extractCommand(c.detail) }}
                </button>
              </div>
            </div>
          </div>
        </aside>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import {
  api,
  type CheckItem,
  type DoctorResponse,
  type PreflightResponse,
  type RepoProbeInfo,
  type RoleConfig,
  type SelftestConfigData,
} from "../api";

interface EditableRole extends RoleConfig {
  name: string;
}

const emit = defineEmits<{
  saved: [];
  notify: [msg: string];
}>();

const loading = ref(true);
const saving = ref(false);
const configExists = ref(false);
const configPathDisplay = ref("selftest/config.yaml");
const form = ref<SelftestConfigData | null>(null);
const originalSnapshot = ref("");
const saveError = ref("");
const validationIssues = ref<Array<{ path: string; message: string }>>([]);

const repoMode = ref<"single" | "multi" | "none">("single");
const backendRepoPath = ref("");
const frontendRepoPath = ref("");
const cleanupOrderText = ref("");
const loadingMasksText = ref("");
const escalationGlobsText = ref("");
const roleRows = ref<EditableRole[]>([]);

const repoProbes = ref<Record<string, RepoProbeInfo>>({});
const roleAuthStatus = ref<
  Record<string, { exists: boolean; resolvedPath: string }>
>({});
const dbhubHints = ref<{ mcpAliases: string[]; sourceIds: string[] }>({
  mcpAliases: [],
  sourceIds: [],
});

const showBackendAdvanced = ref(false);
const backendSectionEl = ref<HTMLElement | null>(null);

const runningDoctor = ref(false);
const runningPreflight = ref(false);
const showDoctorSpinner = ref(false);
const showPreflightSpinner = ref(false);
const diagTab = ref<"preflight" | "doctor">("doctor");
const diagResultsEl = ref<HTMLElement | null>(null);
const doctorRes = ref<DoctorResponse | null>(null);
const preflightRes = ref<PreflightResponse | null>(null);
const doctorMeta = ref("");
const preflightMeta = ref("");
const preflightCaps = ref({ api: true, db: false, ui: false });
const preflightSkipHttp = ref(false);

const driverOptions = [
  { id: "agent-browser" as const, desc: "默认轻量 CLI，复用本机 Chrome 实例" },
  { id: "playwright-mcp" as const, desc: "标准 Playwright MCP，支持隔离无头会话" },
  { id: "ego-browser" as const, desc: "复杂 SSO 兜底，支持人工接管登录" },
];

function sortChecks(checks: CheckItem[]): CheckItem[] {
  const rank = (c: CheckItem) => (!c.ok ? 0 : c.warning ? 1 : 2);
  return [...checks].sort((a, b) => rank(a) - rank(b));
}

const activeChecks = computed(() => {
  const res = diagTab.value === "doctor" ? doctorRes.value : preflightRes.value;
  return res ? sortChecks(res.checks) : [];
});

const activeDiagMeta = computed(() =>
  diagTab.value === "doctor" ? doctorMeta.value : preflightMeta.value,
);

function countFailed(checks: CheckItem[]): number {
  return checks.filter((c) => !c.ok).length;
}

function countWarnings(checks: CheckItem[]): number {
  return checks.filter((c) => c.ok && c.warning).length;
}

function formatRunMeta(elapsedMs: number): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `上次运行 ${hh}:${mm}:${ss} · ${elapsedMs}ms`;
}

function buildPayloadFromForm(): SelftestConfigData {
  const f = JSON.parse(JSON.stringify(form.value)) as SelftestConfigData;
  f.project.repo_mode = repoMode.value;

  if (repoMode.value === "multi") {
    const repos: NonNullable<SelftestConfigData["project"]["repos"]> = {};
    if (backendRepoPath.value.trim()) {
      repos.backend = {
        path: backendRepoPath.value.trim(),
        base_branch: f.project.base_branch || "origin/main",
      };
    }
    if (frontendRepoPath.value.trim()) {
      repos.frontend = {
        path: frontendRepoPath.value.trim(),
        base_branch: f.project.base_branch || "origin/main",
      };
    }
    f.project.repos = Object.keys(repos).length > 0 ? repos : undefined;
  } else {
    f.project.repos = undefined;
  }

  f.database.cleanup_table_order = cleanupOrderText.value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  f.browser.loading_mask_selectors = loadingMasksText.value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  f.backend.escalation_globs = escalationGlobsText.value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const rolesObj: Record<string, RoleConfig> = {};
  for (const r of roleRows.value) {
    const key = r.name.trim();
    if (!key) continue;
    rolesObj[key] = {
      ...(r.state_file?.trim() ? { state_file: r.state_file.trim() } : {}),
      ...(r.ego_profile_id?.trim() ? { ego_profile_id: r.ego_profile_id.trim() } : {}),
      ...(r.verify_url?.trim() ? { verify_url: r.verify_url.trim() } : {}),
      ...(r.expired_indicator?.trim() ? { expired_indicator: r.expired_indicator.trim() } : {}),
    };
  }
  f.browser.roles = rolesObj;
  return f;
}

const isDirty = computed(() => {
  if (!form.value || !originalSnapshot.value) return false;
  return JSON.stringify(buildPayloadFromForm()) !== originalSnapshot.value;
});

function hydrateForm(cfg: SelftestConfigData) {
  form.value = JSON.parse(JSON.stringify(cfg)) as SelftestConfigData;
  if (cfg.project.repo_mode) {
    repoMode.value = cfg.project.repo_mode;
  } else if (cfg.project.repos?.backend || cfg.project.repos?.frontend) {
    repoMode.value = "multi";
  } else {
    repoMode.value = "single";
  }
  backendRepoPath.value = cfg.project.repos?.backend?.path ?? "";
  frontendRepoPath.value = cfg.project.repos?.frontend?.path ?? "";
  cleanupOrderText.value = (cfg.database.cleanup_table_order ?? []).join(", ");
  loadingMasksText.value = (cfg.browser.loading_mask_selectors ?? []).join(", ");
  escalationGlobsText.value = (cfg.backend.escalation_globs ?? []).join(", ");
  roleRows.value = Object.entries(cfg.browser.roles ?? {}).map(([name, r]) => ({
    name,
    ...r,
  }));
  preflightCaps.value = {
    api: true,
    db: cfg.database.enabled,
    ui: cfg.browser.enabled,
  };
  originalSnapshot.value = JSON.stringify(buildPayloadFromForm());
}

async function loadConfigData() {
  loading.value = true;
  try {
    const res = await api.getConfig();
    configExists.value = res.configExists;
    const parts = res.configPath.split(/[/\\]/).filter(Boolean);
    configPathDisplay.value = parts.slice(-3).join("/") || res.configPath;
    repoProbes.value = res.repoProbes;
    roleAuthStatus.value = res.roleAuthStatus;
    dbhubHints.value = res.dbhubHints;
    hydrateForm(res.config);
  } finally {
    loading.value = false;
  }
}

function setRepoMode(mode: "single" | "multi" | "none") {
  repoMode.value = mode;
}

async function probeSideRepo(side: "backend" | "frontend", rawPath: string) {
  if (!rawPath.trim()) {
    delete repoProbes.value[side];
    return;
  }
  try {
    repoProbes.value[side] = await api.probeRepo(rawPath.trim());
  } catch {
    // ignore
  }
}

function addRole() {
  const idx = roleRows.value.length + 1;
  const name = `role_${idx}`;
  roleRows.value.push({
    name,
    state_file: `./selftest/auth/${name}.json`,
    verify_url: "/",
    expired_indicator: "/login",
  });
}

function removeRole(idx: number) {
  roleRows.value.splice(idx, 1);
}

function resetForm() {
  if (!originalSnapshot.value) return;
  hydrateForm(JSON.parse(originalSnapshot.value) as SelftestConfigData);
  saveError.value = "";
  validationIssues.value = [];
}

async function handleSave() {
  if (!form.value) return;
  saving.value = true;
  saveError.value = "";
  validationIssues.value = [];
  try {
    const payload = buildPayloadFromForm();
    await api.saveConfig(payload);
    await loadConfigData();
    emit("saved");
  } catch (err) {
    const e = err as Error & { issues?: Array<{ path: string; message: string }> };
    saveError.value = e.message;
    validationIssues.value = e.issues ?? [];
  } finally {
    saving.value = false;
  }
}

async function handleRunDoctor(userTriggered = false) {
  if (runningDoctor.value) return;
  runningDoctor.value = true;
  if (userTriggered) diagTab.value = "doctor";
  const spinTimer = setTimeout(() => {
    showDoctorSpinner.value = true;
  }, 150);
  const started = performance.now();
  try {
    const res = await api.runDoctor();
    const elapsed = Math.max(1, Math.round(performance.now() - started));
    doctorRes.value = res;
    doctorMeta.value = formatRunMeta(elapsed);
    if (userTriggered) {
      const failed = countFailed(res.checks);
      emit(
        "notify",
        failed === 0
          ? `本机体检完成：${res.checks.length}/${res.checks.length} 项通过（${elapsed}ms）`
          : `本机体检完成：发现 ${failed} 项阻塞（${elapsed}ms）`,
      );
    }
  } catch (err) {
    if (userTriggered) emit("notify", err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(spinTimer);
    showDoctorSpinner.value = false;
    runningDoctor.value = false;
  }
}

async function handleRunPreflight() {
  if (runningPreflight.value) return;
  runningPreflight.value = true;
  diagTab.value = "preflight";
  const spinTimer = setTimeout(() => {
    showPreflightSpinner.value = true;
  }, 150);
  const started = performance.now();
  try {
    const caps: string[] = [];
    if (preflightCaps.value.api) caps.push("api");
    if (preflightCaps.value.db) caps.push("db");
    if (preflightCaps.value.ui) caps.push("ui");
    if (caps.length === 0) caps.push("api");

    const res = await api.runPreflight({
      capabilities: caps,
      skipHttp: preflightSkipHttp.value,
    });
    const elapsed = Math.max(1, Math.round(performance.now() - started));
    preflightRes.value = res;
    preflightMeta.value = formatRunMeta(elapsed);
    const failed = countFailed(res.checks);
    const warns = countWarnings(res.checks);
    emit(
      "notify",
      failed === 0
        ? `项目预检完成：${res.checks.length} 项就绪${warns > 0 ? `（含 ${warns} 条提示）` : ""} · ${elapsed}ms`
        : `项目预检完成：发现 ${failed} 项阻塞 · ${elapsed}ms`,
    );
  } catch (err) {
    emit("notify", err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(spinTimer);
    showPreflightSpinner.value = false;
    runningPreflight.value = false;
  }
}

function extractCommand(detail: string): string | null {
  const m = detail.match(/`([^`]+)`/);
  if (m?.[1] && /^(?:selftest|npm|npx|agent-browser|ego-browser)\s/.test(m[1])) {
    return m[1];
  }
  const sq = detail.match(/'((?:selftest|npm|npx)\s[^']+)'/);
  if (sq?.[1]) return sq[1];
  return null;
}

async function copyCmd(cmd: string) {
  await navigator.clipboard.writeText(cmd);
  emit("notify", `已复制命令：${cmd}`);
}

onMounted(async () => {
  await loadConfigData();
  void handleRunDoctor(false);
});
</script>

<style scoped>
.config-scroll {
  height: 100%;
  overflow-y: auto;
}

.config-wrap {
  max-width: 1240px;
  margin: 0 auto;
  padding: 32px 32px 64px;
}

.config-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 24px;
}

.page-h1 {
  margin: 0;
  font-size: 26px;
  font-weight: 700;
  line-height: 1.22;
  letter-spacing: -0.025em;
  color: var(--ink);
}

.config-sub {
  margin: 4px 0 0;
  font-size: var(--text-sm);
  color: var(--ink-3);
}

.config-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.save-error-banner {
  margin-bottom: 20px;
  padding: 14px 16px;
  background: var(--fail-bg);
  border-left: 3px solid var(--fail);
  color: var(--fail);
  font-size: var(--text-sm);
}

.save-error-banner ul {
  margin: 6px 0 0;
  padding-left: 20px;
}

.config-loading {
  padding: 40px;
  text-align: center;
  color: var(--ink-3);
}

/* Fluid 2-Column Grid: Zero Middle White Void */
.config-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 360px;
  gap: 36px;
  align-items: start;
}

.config-sheet {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
}

.config-sec {
  padding: 28px 32px;
}

.config-sec + .config-sec {
  border-top: 1px solid var(--line);
}

.config-sec-title {
  margin: 0 0 18px;
  font-size: var(--text-h);
  font-weight: 600;
  color: var(--ink);
}

.sec-inline-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.inline-switch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: var(--text-sm);
  color: var(--ink-2);
  cursor: pointer;
}

.inline-switch input {
  width: 15px;
  height: 15px;
  accent-color: var(--accent);
}

.form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 18px 20px;
}

.form-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.form-field.full {
  grid-column: 1 / -1;
}

.field-label {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink-2);
}

.roles-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 8px;
}

.role-row {
  padding-top: 12px;
  border-top: 1px solid var(--line);
}

.role-row:first-child {
  padding-top: 0;
  border-top: none;
}

.role-row-grid {
  display: grid;
  grid-template-columns: 140px minmax(0, 1fr) minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
}

.advanced-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  cursor: pointer;
  list-style: none;
}

.advanced-summary::-webkit-details-marker {
  display: none;
}

/* Right Sticky Diagnostic Rail */
.diag-rail {
  position: sticky;
  top: 20px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  overflow: hidden;
}

.diag-top {
  padding: 20px;
  background: var(--surface-subtle);
  border-bottom: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.diag-title {
  margin: 0;
  font-size: var(--text-h);
  font-weight: 600;
  color: var(--ink);
}

.diag-checks-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 16px;
  font-size: var(--text-sm);
  color: var(--ink-2);
}

.diag-checks-row label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

.diag-checks-row input {
  accent-color: var(--accent);
}

.diag-meta {
  font-size: var(--text-sm);
  color: var(--ink-3);
}

.diag-list {
  display: flex;
  flex-direction: column;
  max-height: calc(100vh - 340px);
  overflow-y: auto;
}

.diag-empty {
  padding: 24px 20px;
  font-size: var(--text-sm);
  color: var(--ink-3);
}

.diag-row {
  padding: 12px 20px;
  border-bottom: 1px solid var(--line);
}

.diag-row:last-child {
  border-bottom: none;
}

.diag-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.diag-key {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink);
  overflow: hidden;
  text-overflow: ellipsis;
}

.diag-detail {
  margin: 4px 0 0;
  font-size: var(--text-sm);
  color: var(--ink-3);
  word-break: break-word;
}

.diag-row-action {
  margin-top: 6px;
}

@media (max-width: 1040px) {
  .config-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .diag-rail {
    position: static;
  }

  .diag-list {
    max-height: none;
  }
}

@media (max-width: 768px) {
  .config-wrap {
    padding: 20px 16px 48px;
  }

  .page-h1 {
    font-size: 22px;
  }

  .config-sec {
    padding: 20px 16px;
  }

  .form-grid,
  .role-row-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
