<template>
  <div class="config-layout">
    <!-- Left Main Guided Form -->
    <div class="config-form-col">
      <div class="form-topbar">
        <div class="form-topbar-left">
          <h1>项目配置（selftest/config.yaml）</h1>
          <span v-if="isDirty" class="badge warn">有未保存修改</span>
          <span v-else-if="configExists" class="badge pass">已同步磁盘</span>
          <span v-else class="badge warn">尚未初始化，保存后自动创建</span>
        </div>
        <div class="form-topbar-actions">
          <button
            type="button"
            class="btn btn-sm"
            :disabled="!isDirty || saving"
            @click="resetForm"
          >
            撤销修改
          </button>
          <button
            type="button"
            class="btn btn-sm btn-primary"
            :disabled="saving"
            @click="handleSave"
          >
            {{ saving ? "保存中..." : "保存配置" }}
          </button>
        </div>
      </div>

      <div v-if="saveError" class="error-banner">
        <strong>{{ saveError }}</strong>
        <ul v-if="validationIssues.length">
          <li v-for="(i, idx) in validationIssues" :key="idx" class="mono">
            {{ i.path || "config" }}: {{ i.message }}
          </li>
        </ul>
      </div>

      <div v-if="loading" class="loading-box">正在加载配置...</div>

      <div v-else-if="form" class="form-sections">
        <!-- Section 1: Project & Repos -->
        <section class="panel form-card">
          <h2 class="card-title">1. 项目与代码仓库</h2>

          <div class="field-grid-2">
            <div class="field">
              <label>项目名称 *</label>
              <input v-model="form.project.name" class="input" placeholder="如 precision-teaching" />
            </div>
            <div class="field">
              <label>默认对比基线分支</label>
              <input v-model="form.project.base_branch" class="input mono" placeholder="origin/main" />
            </div>
          </div>

          <div class="field">
            <label>仓库组织模式</label>
            <div class="segmented">
              <button
                type="button"
                class="seg-btn"
                :class="{ active: !isMultiRepo }"
                @click="setRepoMode(false)"
              >
                单仓库
              </button>
              <button
                type="button"
                class="seg-btn"
                :class="{ active: isMultiRepo }"
                @click="setRepoMode(true)"
              >
                前后端分离双仓库
              </button>
            </div>
          </div>

          <template v-if="isMultiRepo">
            <div class="field">
              <div class="field-label-row">
                <label>后端仓库路径</label>
                <span
                  v-if="repoProbes.backend"
                  class="badge mono"
                  :class="repoProbes.backend.isGitRepo ? 'pass' : 'fail'"
                >
                  {{
                    repoProbes.backend.isGitRepo
                      ? `Git · ${repoProbes.backend.branch}`
                      : repoProbes.backend.exists
                        ? "非 Git 目录"
                        : "路径不存在"
                  }}
                </span>
              </div>
              <input
                v-model="backendRepoPath"
                class="input mono"
                placeholder="./backend-springboot"
                @blur="probeSideRepo('backend', backendRepoPath)"
              />
            </div>

            <div class="field">
              <div class="field-label-row">
                <label>前端仓库路径</label>
                <span
                  v-if="repoProbes.frontend"
                  class="badge mono"
                  :class="repoProbes.frontend.isGitRepo ? 'pass' : 'fail'"
                >
                  {{
                    repoProbes.frontend.isGitRepo
                      ? `Git · ${repoProbes.frontend.branch}`
                      : repoProbes.frontend.exists
                        ? "非 Git 目录"
                        : "路径不存在"
                  }}
                </span>
              </div>
              <input
                v-model="frontendRepoPath"
                class="input mono"
                placeholder="./frontend-vue"
                @blur="probeSideRepo('frontend', frontendRepoPath)"
              />
            </div>
          </template>

          <div class="field">
            <label>工作区目录</label>
            <input v-model="form.project.workspace_root" class="input mono" placeholder="./selftest" />
            <div class="field-hint">默认 ./selftest，自动忽略不进 git；也可改为仓库外路径防 git clean -x 误删。</div>
          </div>
        </section>

        <!-- Section 2: Target Environment -->
        <section class="panel form-card">
          <div class="card-head">
            <h2 class="card-title">2. 测试目标环境</h2>
            <span class="badge warn">严禁填写生产地址</span>
          </div>

          <div class="field-grid-2">
            <div class="field">
              <label>前端页面地址（frontend_base_url）</label>
              <input
                v-model="form.env.frontend_base_url"
                class="input mono"
                placeholder="https://test-app.example.com"
              />
            </div>
            <div class="field">
              <label>后端接口地址（api_base_url）</label>
              <input
                v-model="form.env.api_base_url"
                class="input mono"
                placeholder="https://test-app.example.com/api/v1"
              />
            </div>
          </div>

          <div class="field">
            <label>服务探活地址（health_check_url，可选）</label>
            <input
              v-model="form.env.health_check_url"
              class="input mono"
              placeholder="留空时自动回退探测 api_base_url 或 frontend_base_url"
            />
          </div>
        </section>

        <!-- Section 3: Database Readonly Reconciliation -->
        <section class="panel form-card">
          <div class="card-head">
            <h2 class="card-title">3. 数据库只读对账（复用用户级 DBHub）</h2>
            <label class="switch-label">
              <input v-model="form.database.enabled" type="checkbox" />
              <span>{{ form.database.enabled ? "已启用" : "未启用" }}</span>
            </label>
          </div>

          <div v-if="form.database.enabled" class="sub-fields">
            <div class="field-grid-2">
              <div class="field">
                <label>目标测试库标识（source_id）</label>
                <input
                  v-model="form.database.source_id"
                  class="input mono"
                  list="dbhub-source-ids"
                  placeholder="选择或输入 dbhub.toml 中的 source id"
                />
                <datalist id="dbhub-source-ids">
                  <option
                    v-for="sid in dbhubHints.sourceIds"
                    :key="sid"
                    :value="sid"
                  />
                </datalist>
                <div class="field-hint">
                  锁定本项目允许查询的测试库，防止多库选错或误连生产（{{
                    dbhubHints.sourceIds.length > 0
                      ? `已从本机发现 ${dbhubHints.sourceIds.length} 个候选 source_id`
                      : "未在本机探测到候选 source_id，可手动填写"
                  }}）。
                </div>
              </div>

              <div class="field">
                <label>Codex MCP 别名（mcp_server）</label>
                <input
                  v-model="form.database.mcp_server"
                  class="input mono"
                  list="dbhub-mcp-aliases"
                  placeholder="默认 dbhub"
                />
                <datalist id="dbhub-mcp-aliases">
                  <option
                    v-for="alias in dbhubHints.mcpAliases"
                    :key="alias"
                    :value="alias"
                  />
                </datalist>
              </div>
            </div>

            <div class="field">
              <label>兜底删表顺序（逗号分隔，通常留空即可）</label>
              <input
                v-model="cleanupOrderText"
                class="input mono"
                placeholder="如 order_items, orders（默认按 parent 级联关系自动推导）"
              />
            </div>
          </div>
        </section>

        <!-- Section 4: Browser UI Testing -->
        <section class="panel form-card">
          <div class="card-head">
            <h2 class="card-title">4. 浏览器 UI 测试与测试角色</h2>
            <label class="switch-label">
              <input v-model="form.browser.enabled" type="checkbox" />
              <span>{{ form.browser.enabled ? "已启用" : "未启用" }}</span>
            </label>
          </div>

          <div v-if="form.browser.enabled" class="sub-fields">
            <div class="field">
              <label>浏览器驱动引擎</label>
              <div class="driver-grid">
                <button
                  v-for="d in driverOptions"
                  :key="d.id"
                  type="button"
                  class="driver-card"
                  :class="{ active: form.browser.driver === d.id }"
                  @click="form.browser.driver = d.id"
                >
                  <strong class="mono">{{ d.id }}</strong>
                  <span>{{ d.desc }}</span>
                </button>
              </div>
            </div>

            <!-- Driver-specific dynamic section: playwright-mcp -->
            <div
              v-if="form.browser.driver === 'playwright-mcp'"
              class="driver-extra"
            >
              <div class="field-grid-3">
                <div class="field">
                  <label>MCP 别名</label>
                  <input v-model="form.browser.mcp_server" class="input mono" />
                </div>
                <div class="field">
                  <label>内核</label>
                  <select v-model="form.browser.playwright_mcp.browser" class="select">
                    <option value="chromium">chromium</option>
                    <option value="chrome">chrome</option>
                    <option value="msedge">msedge</option>
                    <option value="firefox">firefox</option>
                    <option value="webkit">webkit</option>
                  </select>
                </div>
                <div class="field">
                  <label>视口尺寸</label>
                  <input
                    v-model="form.browser.playwright_mcp.viewport_size"
                    class="input mono"
                    placeholder="1280x800"
                  />
                </div>
              </div>
              <div class="checkbox-row">
                <label class="switch-label">
                  <input v-model="form.browser.playwright_mcp.headless" type="checkbox" />
                  <span>无头后台运行（--headless，避免弹窗打断工作）</span>
                </label>
                <label class="switch-label">
                  <input v-model="form.browser.playwright_mcp.isolated" type="checkbox" />
                  <span>会话隔离（--isolated）</span>
                </label>
              </div>
            </div>

            <!-- Driver-specific dynamic section: ego-browser -->
            <div
              v-if="form.browser.driver === 'ego-browser'"
              class="driver-extra"
            >
              <div class="field-grid-2">
                <div class="field">
                  <label>默认测试 Profile ID</label>
                  <input
                    v-model="form.browser.ego.profile_id"
                    class="input mono"
                    placeholder="如 Profile 4（仅使用纯测试账号 Profile）"
                  />
                </div>
                <div class="field">
                  <label>ego server_name（可选）</label>
                  <input
                    v-model="form.browser.ego.server_name"
                    class="input mono"
                    placeholder="默认留空"
                  />
                </div>
              </div>
            </div>

            <div class="field-grid-2">
              <div class="field">
                <label>加载遮罩选择器（逗号分隔，可选）</label>
                <input
                  v-model="loadingMasksText"
                  class="input mono"
                  placeholder=".arco-spin-mask, .arco-modal-mask"
                />
              </div>
              <div class="field">
                <label>阶段 5 E2E 沉淀目录</label>
                <input
                  v-model="form.browser.e2e_output_dir"
                  class="input mono"
                  placeholder="./selftest/e2e"
                />
              </div>
            </div>
          </div>

          <!-- Roles table (always visible because API direct probe also reuses auth/<role>.json!) -->
          <div class="roles-block">
            <div class="roles-head">
              <div>
                <strong>测试角色与登录态</strong>
                <span class="field-hint">（内置 HTTP 发包器与浏览器 UI 共用）</span>
              </div>
              <button type="button" class="btn btn-sm" @click="addRole">
                + 添加角色
              </button>
            </div>

            <div v-if="roleRows.length === 0" class="field-hint">
              暂未配置角色（纯匿名或无登录接口可留空）。
            </div>

            <div v-else class="roles-list">
              <div v-for="(r, idx) in roleRows" :key="idx" class="role-card">
                <div class="role-card-head">
                  <span class="mono role-tag">{{ r.name || `角色 #${idx + 1}` }}</span>
                  <div class="role-card-head-right">
                    <span
                      v-if="roleAuthStatus[r.name]"
                      class="badge"
                      :class="roleAuthStatus[r.name]?.exists ? 'pass' : 'warn'"
                    >
                      {{ roleAuthStatus[r.name]?.exists ? "登录态文件存在" : "待保存登录态" }}
                    </span>
                    <button
                      type="button"
                      class="btn btn-sm btn-ghost"
                      @click="removeRole(idx)"
                    >
                      删除
                    </button>
                  </div>
                </div>
                <div class="field-grid-2">
                  <div class="field">
                    <label>角色代号</label>
                    <input v-model="r.name" class="input mono" placeholder="如 teacher_a" />
                  </div>
                  <div class="field">
                    <label>登录态文件（state_file）</label>
                    <input
                      v-model="r.state_file"
                      class="input mono"
                      placeholder="./selftest/auth/teacher_a.json"
                    />
                  </div>
                </div>
                <div
                  :class="form.browser.driver === 'ego-browser' ? 'field-grid-3' : 'field-grid-2'"
                  style="margin-top: 10px"
                >
                  <div class="field">
                    <label>验活路径（verify_url）</label>
                    <input v-model="r.verify_url" class="input mono" placeholder="/dashboard" />
                  </div>
                  <div class="field">
                    <label>过期跳转特征（expired_indicator）</label>
                    <input
                      v-model="r.expired_indicator"
                      class="input mono"
                      placeholder="如 /login 或 login.example.com"
                    />
                  </div>
                  <div v-if="form.browser.driver === 'ego-browser'" class="field">
                    <label>专属 ego Profile（可选）</label>
                    <input
                      v-model="r.ego_profile_id"
                      class="input mono"
                      placeholder="如 Profile 4"
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- Section 5: Backend Unit Test & Advanced (Collapsed by default) -->
        <section ref="backendSectionEl" class="panel form-card">
          <button
            type="button"
            class="collapse-trigger"
            @click="showBackendAdvanced = !showBackendAdvanced"
          >
            <span class="card-title">5. 后端单测与高级规则（默认折叠，通常保持默认即可）</span>
            <span class="mono">{{ showBackendAdvanced ? "收起 ▲" : "展开 ▼" }}</span>
          </button>

          <div v-if="showBackendAdvanced" class="sub-fields">
            <div class="field">
              <label>后端单测命令（test_cmd）</label>
              <textarea
                v-model="form.backend.test_cmd"
                class="textarea mono"
                rows="3"
                placeholder="mvn test"
              ></textarea>
              <div class="field-hint">
                如项目使用私有 Maven settings 或 pom 默认 skipTests=true，可在此显式传入 -s 与 -DskipTests=false。
              </div>
            </div>
            <div class="field-grid-2">
              <div class="field">
                <label>阶段 5 JUnit 沉淀目录</label>
                <input v-model="form.backend.test_output_dir" class="input mono" />
              </div>
              <div class="field">
                <label>OpenAPI 文档地址（可选）</label>
                <input
                  v-model="form.backend.openapi_url"
                  class="input mono"
                  placeholder="http://localhost:8080/v3/api-docs"
                />
              </div>
            </div>
            <div class="field">
              <label>保守升档路径规则（逗号分隔 glob）</label>
              <input v-model="escalationGlobsText" class="input mono" />
            </div>
          </div>
        </section>
      </div>
    </div>

    <!-- Right Sticky Diagnostics Panel -->
    <aside class="diag-col">
      <div class="panel diag-panel">
        <div class="diag-head">
          <h2 class="card-title">环境体检与项目预检</h2>
          <p class="field-hint" style="margin: 4px 0 0">
            修改配置后先「保存配置」，再点击「项目预检」核验当前项目能力。
          </p>
        </div>

        <div class="diag-actions">
          <button
            type="button"
            class="btn btn-sm diag-btn"
            :class="{ 'is-busy': showDoctorSpinner }"
            @click="handleRunDoctor(true)"
          >
            <span v-if="showDoctorSpinner" class="spinner" aria-hidden="true"></span>
            <span>本机体检 (Doctor)</span>
          </button>
          <button
            type="button"
            class="btn btn-sm btn-primary diag-btn"
            :class="{ 'is-busy': showPreflightSpinner }"
            @click="handleRunPreflight"
          >
            <span v-if="showPreflightSpinner" class="spinner" aria-hidden="true"></span>
            <span>项目预检 (Preflight)</span>
          </button>
        </div>

        <div class="cap-checks">
          <label class="switch-label">
            <input v-model="preflightCaps.api" type="checkbox" />
            <span>接口/构建</span>
          </label>
          <label class="switch-label">
            <input v-model="preflightCaps.db" type="checkbox" />
            <span>数据库</span>
          </label>
          <label class="switch-label">
            <input v-model="preflightCaps.ui" type="checkbox" />
            <span>页面 UI</span>
          </label>
          <label class="switch-label">
            <input v-model="preflightSkipHttp" type="checkbox" />
            <span>跳过在线探活</span>
          </label>
        </div>

        <div v-if="isDirty" class="diag-dirty-hint">
          当前表单有未保存修改；「项目预检」将按磁盘已保存配置执行。
        </div>

        <!-- Result Switcher Tabs (so Preflight is NEVER hidden below Doctor!) -->
        <div class="diag-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            class="diag-tab"
            :class="{ active: diagTab === 'preflight' }"
            @click="diagTab = 'preflight'"
          >
            <span>项目预检</span>
            <span
              v-if="preflightRes"
              class="diag-tab-count mono"
              :class="preflightRes.ok ? 'pass' : 'fail'"
            >
              {{ countPassed(preflightRes.checks) }}/{{ preflightRes.checks.length }}
            </span>
            <span v-else class="diag-tab-count">未运行</span>
          </button>
          <button
            type="button"
            role="tab"
            class="diag-tab"
            :class="{ active: diagTab === 'doctor' }"
            @click="diagTab = 'doctor'"
          >
            <span>本机体检</span>
            <span
              v-if="doctorRes"
              class="diag-tab-count mono"
              :class="doctorRes.ok ? 'pass' : 'fail'"
            >
              {{ countPassed(doctorRes.checks) }}/{{ doctorRes.checks.length }}
            </span>
          </button>
        </div>

        <div ref="diagResultsEl" class="diag-results">
          <!-- Tab 1: Preflight Results -->
          <template v-if="diagTab === 'preflight'">
            <div v-if="!preflightRes" class="diag-empty">
              <p>尚未运行当前项目预检。</p>
              <button
                type="button"
                class="btn btn-sm btn-primary"
                @click="handleRunPreflight"
              >
                立即运行项目预检
              </button>
            </div>
            <div v-else class="diag-group">
              <div class="diag-group-head">
                <div>
                  <strong>当前项目预检</strong>
                  <div v-if="preflightMeta" class="diag-meta mono">{{ preflightMeta }}</div>
                </div>
                <span class="badge" :class="preflightRes.ok ? 'pass' : 'fail'">
                  {{ preflightRes.ok ? "全部就绪" : "存在阻塞项" }}
                </span>
              </div>
              <div class="diag-summary-bar mono">
                <span class="pass-text">{{ countPassed(preflightRes.checks) }} 通过</span>
                <span>·</span>
                <span class="warn-text">{{ countWarnings(preflightRes.checks) }} 提示</span>
                <span>·</span>
                <span class="fail-text">{{ countFailed(preflightRes.checks) }} 阻塞</span>
              </div>
              <div class="check-list">
                <div
                  v-for="c in sortedPreflightChecks"
                  :key="c.name"
                  class="check-item"
                  :class="!c.ok ? 'is-fail' : c.warning ? 'is-warn' : 'is-pass'"
                >
                  <div class="check-item-head">
                    <span
                      class="badge"
                      :class="!c.ok ? 'fail' : c.warning ? 'warn' : 'pass'"
                    >
                      {{ !c.ok ? "阻塞" : c.warning ? "提示" : "通过" }}
                    </span>
                    <span class="mono check-name" :title="c.name">{{ c.name }}</span>
                  </div>
                  <div class="check-detail">{{ c.detail }}</div>
                  <div
                    v-if="extractCommand(c.detail) || (c.name.startsWith('build.') && (!c.ok || c.warning))"
                    class="check-extra-actions"
                  >
                    <button
                      v-if="extractCommand(c.detail)"
                      type="button"
                      class="btn btn-sm copy-cmd-btn mono"
                      @click="copyCmd(extractCommand(c.detail)!)"
                    >
                      复制：{{ extractCommand(c.detail) }}
                    </button>
                    <button
                      v-if="c.name.startsWith('build.') && (!c.ok || c.warning)"
                      type="button"
                      class="btn btn-sm"
                      @click="focusBackendConfig"
                    >
                      去调整单测命令
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </template>

          <!-- Tab 2: Doctor Results -->
          <template v-else>
            <div v-if="!doctorRes" class="diag-empty">
              <p>正在检测本机工具链...</p>
            </div>
            <div v-else class="diag-group">
              <div class="diag-group-head">
                <div>
                  <strong>本机工具链（v{{ doctorRes.packageVersion }}）</strong>
                  <div v-if="doctorMeta" class="diag-meta mono">{{ doctorMeta }}</div>
                </div>
                <span class="badge" :class="doctorRes.ok ? 'pass' : 'fail'">
                  {{ doctorRes.ok ? "通过" : "异常" }}
                </span>
              </div>
              <div class="diag-summary-bar mono">
                <span class="pass-text">{{ countPassed(doctorRes.checks) }} 通过</span>
                <span>·</span>
                <span class="warn-text">{{ countWarnings(doctorRes.checks) }} 提示</span>
                <span>·</span>
                <span class="fail-text">{{ countFailed(doctorRes.checks) }} 阻塞</span>
              </div>
              <div class="check-list">
                <div
                  v-for="c in sortedDoctorChecks"
                  :key="c.name"
                  class="check-item"
                  :class="!c.ok ? 'is-fail' : c.warning ? 'is-warn' : 'is-pass'"
                >
                  <div class="check-item-head">
                    <span
                      class="badge"
                      :class="!c.ok ? 'fail' : c.warning ? 'warn' : 'pass'"
                    >
                      {{ !c.ok ? "阻塞" : c.warning ? "提示" : "通过" }}
                    </span>
                    <span class="mono check-name" :title="c.name">{{ c.name }}</span>
                  </div>
                  <div class="check-detail">{{ c.detail }}</div>
                  <div v-if="extractCommand(c.detail)" class="check-extra-actions">
                    <button
                      type="button"
                      class="btn btn-sm copy-cmd-btn mono"
                      @click="copyCmd(extractCommand(c.detail)!)"
                    >
                      复制：{{ extractCommand(c.detail) }}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </template>
        </div>
      </div>
    </aside>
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
const form = ref<SelftestConfigData | null>(null);
const originalSnapshot = ref("");
const saveError = ref("");
const validationIssues = ref<Array<{ path: string; message: string }>>([]);

const isMultiRepo = ref(false);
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
  { id: "agent-browser" as const, desc: "默认轻量 CLI，复用本机 Chrome" },
  { id: "playwright-mcp" as const, desc: "标准 Playwright MCP，默认无头隔离" },
  { id: "ego-browser" as const, desc: "复杂 SSO 兜底，支持人机协同接管" },
];

function sortChecks(checks: CheckItem[]): CheckItem[] {
  const rank = (c: CheckItem) => (!c.ok ? 0 : c.warning ? 1 : 2);
  return [...checks].sort((a, b) => rank(a) - rank(b));
}

const sortedDoctorChecks = computed(() =>
  doctorRes.value ? sortChecks(doctorRes.value.checks) : [],
);

const sortedPreflightChecks = computed(() =>
  preflightRes.value ? sortChecks(preflightRes.value.checks) : [],
);

function countPassed(checks: CheckItem[]): number {
  return checks.filter((c) => c.ok && !c.warning).length;
}

function countWarnings(checks: CheckItem[]): number {
  return checks.filter((c) => c.ok && c.warning).length;
}

function countFailed(checks: CheckItem[]): number {
  return checks.filter((c) => !c.ok).length;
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

  if (isMultiRepo.value) {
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
      ...(r.ego_profile_id?.trim()
        ? { ego_profile_id: r.ego_profile_id.trim() }
        : {}),
      ...(r.verify_url?.trim() ? { verify_url: r.verify_url.trim() } : {}),
      ...(r.expired_indicator?.trim()
        ? { expired_indicator: r.expired_indicator.trim() }
        : {}),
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
  isMultiRepo.value = Boolean(
    cfg.project.repos?.backend || cfg.project.repos?.frontend,
  );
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
    repoProbes.value = res.repoProbes;
    roleAuthStatus.value = res.roleAuthStatus;
    dbhubHints.value = res.dbhubHints;
    hydrateForm(res.config);
  } finally {
    loading.value = false;
  }
}

function setRepoMode(multi: boolean) {
  isMultiRepo.value = multi;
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
  if (userTriggered) {
    diagTab.value = "doctor";
  }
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
      diagResultsEl.value?.scrollTo({ top: 0, behavior: "smooth" });
      const failed = countFailed(res.checks);
      emit(
        "notify",
        failed === 0
          ? `本机体检完成：${res.checks.length}/${res.checks.length} 项通过（${elapsed}ms）`
          : `本机体检完成：发现 ${failed} 项阻塞（${elapsed}ms）`,
      );
    }
  } catch (err) {
    if (userTriggered) {
      emit("notify", err instanceof Error ? err.message : String(err));
    }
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
    diagResultsEl.value?.scrollTo({ top: 0, behavior: "smooth" });
    const failed = countFailed(res.checks);
    const warns = countWarnings(res.checks);
    emit(
      "notify",
      failed === 0
        ? `项目预检完成：${res.checks.length} 项全部就绪${warns > 0 ? `（含 ${warns} 条提示）` : ""} · ${elapsed}ms`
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

function focusBackendConfig() {
  showBackendAdvanced.value = true;
  setTimeout(() => {
    backendSectionEl.value?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, 60);
}

onMounted(async () => {
  await loadConfigData();
  void handleRunDoctor(false);
});
</script>

<style scoped>
.config-layout {
  display: flex;
  align-items: stretch;
  gap: 24px;
  max-width: 1380px;
  width: 100%;
  height: 100%;
  margin: 0 auto;
  padding: 0 24px;
  overflow: hidden;
}

.config-form-col {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding: 0 2px 40px 0;
}

.form-topbar {
  position: sticky;
  top: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 0 12px;
  margin-bottom: 14px;
  background: var(--bg-canvas);
  border-bottom: 1px solid var(--border);
}

.form-topbar-left {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  min-width: 0;
}

.form-topbar-left h1 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.form-topbar-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.error-banner {
  padding: 12px 14px;
  margin-bottom: 14px;
  background: var(--fail-bg);
  border: 1px solid var(--fail-border);
  border-radius: var(--radius-md);
  color: var(--fail);
  font-size: 13px;
}

.error-banner ul {
  margin: 6px 0 0;
  padding-left: 18px;
}

.loading-box {
  padding: 36px;
  text-align: center;
  color: var(--ink-secondary);
}

.form-sections {
  display: flex;
  flex-direction: column;
  gap: 16px;
  width: 100%;
}

.form-card {
  padding: 16px 18px;
}

.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}

.card-title {
  margin: 0 0 12px;
  font-size: 14.5px;
  font-weight: 600;
}

.card-head .card-title {
  margin-bottom: 0;
}

.field {
  margin-bottom: 12px;
  min-width: 0;
}

.field:last-child {
  margin-bottom: 0;
}

.field label {
  display: block;
  margin-bottom: 5px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ink-secondary);
}

.field-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 5px;
}

.field-label-row label {
  margin-bottom: 0;
}

.field-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.field-grid-3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.segmented {
  display: inline-flex;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-md);
  overflow: hidden;
}

.seg-btn {
  padding: 6px 12px;
  border: none;
  background: var(--bg-surface);
  color: var(--ink-secondary);
  font-size: 12.5px;
  cursor: pointer;
}

.seg-btn.active {
  background: var(--accent);
  color: #ffffff;
  font-weight: 500;
}

.switch-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--ink-primary);
  cursor: pointer;
}

.sub-fields {
  margin-top: 12px;
}

.driver-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.driver-card {
  text-align: left;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-strong);
  background: var(--bg-surface);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.driver-card strong {
  font-size: 12.5px;
  color: var(--ink-primary);
}

.driver-card span {
  font-size: 11.5px;
  color: var(--ink-secondary);
}

.driver-card.active {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.driver-extra {
  padding: 12px;
  margin-bottom: 12px;
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
  border: 1px solid var(--border);
}

.checkbox-row {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  margin-top: 8px;
}

.roles-block {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
}

.roles-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}

.roles-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.role-card {
  padding: 12px;
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
  border: 1px solid var(--border);
}

.role-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  margin-bottom: 10px;
  border-bottom: 1px solid var(--border);
}

.role-tag {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-primary);
}

.role-card-head-right {
  display: flex;
  align-items: center;
  gap: 6px;
}

.collapse-trigger {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  border: none;
  background: transparent;
  padding: 0;
  cursor: pointer;
  color: var(--ink-primary);
}

.collapse-trigger .card-title {
  margin: 0;
}

/* Right sticky diagnostics column */
.diag-col {
  width: 420px;
  flex: 0 0 420px;
  padding: 16px 0 24px;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.diag-panel {
  padding: 16px;
  display: flex;
  flex-direction: column;
  min-height: 0;
  max-height: 100%;
}

.diag-head {
  margin-bottom: 12px;
}

.diag-head .card-title {
  margin-bottom: 0;
}

.diag-actions {
  display: flex;
  gap: 8px;
  margin-bottom: 10px;
}

.diag-btn {
  flex: 1 1 0;
  min-width: 0;
  height: 32px;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}

.diag-btn.is-busy {
  cursor: progress;
}

.cap-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  padding: 8px 10px;
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
  border: 1px solid var(--border);
  margin-bottom: 10px;
}

.diag-dirty-hint {
  margin-bottom: 10px;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  background: var(--warn-bg);
  border: 1px solid var(--warn-border);
  color: var(--warn);
  font-size: 12px;
}

.diag-tabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 3px;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  margin-bottom: 12px;
  flex-shrink: 0;
}

.diag-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 8px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--ink-secondary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}

.diag-tab:hover {
  color: var(--ink-primary);
}

.diag-tab.active {
  background: var(--bg-surface);
  color: var(--ink-primary);
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
}

.diag-tab-count {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-subtle);
  color: var(--ink-secondary);
}

.diag-tab-count.pass {
  background: var(--pass-bg);
  color: var(--pass);
}

.diag-tab-count.fail {
  background: var(--fail-bg);
  color: var(--fail);
}

.diag-results {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-right: 2px;
}

.diag-empty {
  padding: 28px 12px;
  text-align: center;
  color: var(--ink-secondary);
  font-size: 13px;
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
}

.diag-empty p {
  margin: 0 0 10px;
}

.diag-group-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
  font-size: 13px;
}

.diag-meta {
  font-size: 11px;
  color: var(--ink-muted);
  margin-top: 2px;
}

.diag-summary-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  font-size: 12px;
  color: var(--ink-secondary);
}

.pass-text { color: var(--pass); font-weight: 500; }
.warn-text { color: var(--warn); font-weight: 500; }
.fail-text { color: var(--fail); font-weight: 500; }

.check-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.check-item {
  padding: 8px 10px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  border-left: 3px solid var(--border-strong);
  background: var(--bg-canvas);
}

.check-item.is-pass { border-left-color: var(--pass); }
.check-item.is-warn { border-left-color: var(--warn); }
.check-item.is-fail { border-left-color: var(--fail); background: var(--fail-bg); }

.check-item-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 3px;
  min-width: 0;
}

.check-name {
  font-size: 11.5px;
  color: var(--ink-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.check-detail {
  font-size: 12px;
  color: var(--ink-primary);
  line-height: 1.45;
  word-break: break-word;
}

.check-extra-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}

.copy-cmd-btn {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}

@media (max-width: 1080px) {
  .config-layout {
    flex-direction: column;
    overflow-y: auto;
    padding: 0 16px 32px;
  }

  .config-form-col {
    flex: none;
    overflow-y: visible;
    padding: 0;
  }

  .diag-col {
    width: 100%;
    flex: none;
    padding: 0;
  }

  .diag-panel {
    max-height: none;
  }

  .diag-results {
    overflow-y: visible;
  }
}
</style>
