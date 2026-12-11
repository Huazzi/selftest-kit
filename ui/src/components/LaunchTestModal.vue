<template>
  <div v-if="open" class="modal-backdrop" @click.self="emit('close')">
    <div class="modal-card panel" role="dialog" aria-label="发起自测任务">
      <!-- Modal Header -->
      <header class="modal-head">
        <div>
          <h2>发起本地自测（交给 Codex 执行）</h2>
          <p class="field-hint" style="margin: 2px 0 0">
            独立测试工程师隔离模式：仅在 selftest/ 写入产物，严禁修改业务源码与已有单测。
          </p>
        </div>
        <div class="modal-head-right">
          <span
            v-if="codexStatus"
            class="badge mono"
            :class="codexStatus.available ? 'pass' : 'warn'"
          >
            {{
              codexStatus.available
                ? `${codexStatus.version || "codex"} 就绪`
                : "未检测到本机 codex"
            }}
          </span>
          <button type="button" class="btn btn-sm btn-ghost" @click="emit('close')">
            关闭
          </button>
        </div>
      </header>

      <!-- Scrollable Body -->
      <div class="modal-body">
        <!-- 1. Run Mode & Title -->
        <section class="launch-section">
          <div class="launch-grid-2">
            <div class="field">
              <label>测试模式</label>
              <div class="segmented">
                <button
                  type="button"
                  class="seg-btn"
                  :class="{ active: mode === 'new' }"
                  @click="mode = 'new'"
                >
                  开启新一轮需求自测
                </button>
                <button
                  type="button"
                  class="seg-btn"
                  :class="{ active: mode === 'rerun' }"
                  :disabled="runs.length === 0"
                  @click="mode = 'rerun'"
                >
                  追加复测 (R2 / R3)
                </button>
              </div>
            </div>

            <div class="field">
              <label>本次任务名称（可选）</label>
              <input
                v-model="title"
                class="input"
                placeholder="如 讲解视频需求 R4（留空自动根据 PRD/分支命名）"
              />
            </div>
          </div>

          <div v-if="mode === 'rerun'" class="rerun-box">
            <div class="field" style="margin-bottom: 8px">
              <label>选择要追加轮次的历史任务</label>
              <select v-model="rerunRunId" class="select mono">
                <option v-for="r in runs" :key="r.runId" :value="r.runId">
                  {{ r.title }} ({{ r.runId }} · 当前 {{ r.latestRound }} · {{ r.latestConclusion }})
                </option>
              </select>
            </div>
            <label class="switch-label">
              <input v-model="reuseCharter" type="checkbox" />
              <span>沿用该任务现有 charter.md 清单，预检通过后直接进入执行（跳过人工闸门 1）</span>
            </label>
          </div>
        </section>

        <!-- 2. PRD Context: Side-by-Side Local Picker + Notes/Lark Links -->
        <section class="launch-section">
          <div class="section-label-row">
            <strong>需求 / PRD 上下文</strong>
            <span class="field-hint">可同时指定本机 PRD 文件/目录，以及粘贴要点或飞书文档链接</span>
          </div>

          <div class="prd-split">
            <!-- Left: Local PRD Directory / Files -->
            <div class="prd-pane">
              <div class="prd-pane-head">
                <span class="prd-pane-title">本机 PRD 目录 / 文件</span>
                <button
                  type="button"
                  class="btn btn-sm"
                  @click="toggleBrowser"
                >
                  {{ showBrowser ? "收起目录浏览器" : "浏览本机目录..." }}
                </button>
              </div>

              <div class="manual-path-row">
                <input
                  v-model="manualPathInput"
                  class="input mono"
                  placeholder="输入或粘贴本机路径后回车..."
                  @keydown.enter.prevent="addManualPath"
                />
                <button type="button" class="btn btn-sm" @click="addManualPath">
                  添加
                </button>
              </div>

              <!-- Selected PRD Chips -->
              <div v-if="prdPaths.length > 0" class="selected-paths">
                <div v-for="(p, idx) in prdPaths" :key="p" class="path-chip mono">
                  <span class="path-chip-text" :title="p">{{ p }}</span>
                  <button
                    type="button"
                    class="path-chip-del"
                    title="移除"
                    @click="prdPaths.splice(idx, 1)"
                  >
                    ×
                  </button>
                </div>
              </div>
              <div v-else class="field-hint">
                暂未选择本机文件/目录（可直接点右上角「浏览本机目录」勾选）。
              </div>

              <!-- Inline Local Directory Browser -->
              <div v-if="showBrowser" class="fs-browser">
                <div class="fs-browser-bar">
                  <button
                    type="button"
                    class="btn btn-sm"
                    :disabled="!fsData?.parentPath || fsLoading"
                    @click="fsData?.parentPath && loadDir(fsData.parentPath)"
                  >
                    ↑ 上一级
                  </button>
                  <span class="mono fs-cur-path" :title="fsData?.currentPath">
                    {{ fsData?.currentPath || "加载中..." }}
                  </span>
                  <button
                    v-if="fsData?.currentPath"
                    type="button"
                    class="btn btn-sm btn-primary"
                    @click="addPath(fsData.currentPath)"
                  >
                    选此目录
                  </button>
                </div>

                <div v-if="fsError" class="field-error" style="padding: 6px 8px">
                  {{ fsError }}
                </div>
                <div v-else class="fs-entries">
                  <div v-if="fsLoading" class="fs-empty">读取目录中...</div>
                  <div v-else-if="!fsData?.entries.length" class="fs-empty">
                    当前目录为空
                  </div>
                  <div
                    v-for="entry in fsData?.entries ?? []"
                    :key="entry.path"
                    class="fs-entry"
                    :class="{ selected: prdPaths.includes(entry.path) }"
                  >
                    <button
                      type="button"
                      class="fs-entry-main"
                      @click="entry.isDirectory ? loadDir(entry.path) : togglePath(entry.path)"
                    >
                      <span class="fs-icon">{{ entry.isDirectory ? "📁" : "📄" }}</span>
                      <span class="mono fs-name">{{ entry.name }}</span>
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm btn-ghost"
                      @click="togglePath(entry.path)"
                    >
                      {{ prdPaths.includes(entry.path) ? "已选 ✓" : "选择" }}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <!-- Right: Notes / Lark Links -->
            <div class="prd-pane">
              <div class="prd-pane-head">
                <span class="prd-pane-title">需求要点 / 飞书文档链接</span>
              </div>
              <textarea
                v-model="prdNotes"
                class="textarea prd-textarea"
                rows="8"
                placeholder="可粘贴：&#10;1. 飞书文档链接（如 https://xxx.feishu.cn/docx/...）&#10;2. 本次改动核心验收要点或重点关注的边界&#10;3. 需要跳过或优先验证的场景说明"
              ></textarea>
            </div>
          </div>
        </section>

        <!-- 3. Live Git Diff Summary + Per-run Overrides -->
        <section class="launch-section">
          <div class="diff-summary-box">
            <div class="diff-head">
              <strong>当前代码仓库变更核对</strong>
              <span v-if="analyzing" class="field-hint">正在分析 Git diff...</span>
              <span
                v-else-if="analyzeRes?.ok && analyzeRes.analysis"
                class="badge accent mono"
              >
                {{ analyzeRes.analysis.changeType }} · 共 {{ analyzeRes.analysis.summary.totalFiles }} 个变更文件
              </span>
              <span v-else-if="analyzeRes && !analyzeRes.ok" class="badge warn">
                未获取到 Git diff（{{ analyzeRes.error }}）
              </span>
            </div>
            <div v-if="analyzeRes?.ok && analyzeRes.repos" class="repo-chips mono">
              <span
                v-for="rp in analyzeRes.repos"
                :key="rp.role + rp.path"
                class="repo-chip"
              >
                <strong>{{ rp.role === "single" ? "仓库" : rp.role }}</strong>:
                {{ rp.branch }} ({{ rp.commit.slice(0, 7) }}) · {{ rp.changedCount }} 改动
              </span>
            </div>
          </div>

          <div class="override-grid">
            <div class="field">
              <label>本次启用测试能力</label>
              <div class="cap-row">
                <label class="switch-label">
                  <input v-model="caps.api" type="checkbox" />
                  <span>单测 / 接口</span>
                </label>
                <label class="switch-label">
                  <input v-model="caps.db" type="checkbox" />
                  <span>数据库只读对账</span>
                </label>
                <label class="switch-label">
                  <input v-model="caps.ui" type="checkbox" />
                  <span>浏览器 UI</span>
                </label>
              </div>
            </div>

            <div class="field">
              <label>本次浏览器驱动（不改写 config.yaml）</label>
              <select v-model="driverOverride" class="select mono">
                <option value="">沿用 config.yaml 默认（{{ defaultDriver }}）</option>
                <option value="agent-browser">agent-browser（默认轻量 CLI）</option>
                <option value="playwright-mcp">playwright-mcp（无头 MCP）</option>
                <option value="ego-browser">ego-browser（复杂 SSO 协同）</option>
              </select>
            </div>

            <div class="field">
              <label>命令审批策略</label>
              <select v-model="approvalMode" class="select">
                <option value="auto-safe">托管安全放行（常规测试命令自动放行，修改源码必拦截）</option>
                <option value="on-request">严格逐条审批（所有命令在界面确认后执行）</option>
              </select>
            </div>
          </div>
        </section>

        <!-- 4. Pre-launch Silent Preflight Check -->
        <section class="preflight-strip" :class="preflightStripClass">
          <div class="preflight-strip-left">
            <span v-if="checkingPreflight" class="badge">正在执行发车前体检...</span>
            <template v-else-if="preflightRes">
              <span class="badge" :class="preflightRes.ok ? 'pass' : 'fail'">
                {{ preflightRes.ok ? "发车预检绿灯" : "预检存在阻塞项" }}
              </span>
              <span class="preflight-strip-text">
                {{
                  preflightRes.ok
                    ? `${preflightRes.checks.length}/${preflightRes.checks.length} 项能力就绪，可直接开始自测`
                    : blockedSummary
                }}
              </span>
            </template>
            <span v-else-if="preflightError" class="preflight-strip-text">
              {{ preflightError }}
            </span>
          </div>
          <div class="preflight-strip-right">
            <button
              type="button"
              class="btn btn-sm btn-ghost"
              @click="runQuickPreflight"
            >
              重新检测
            </button>
            <button
              type="button"
              class="btn btn-sm"
              @click="emit('go-config')"
            >
              去「配置与体检」修改 →
            </button>
          </div>
        </section>

        <div v-if="launchError" class="launch-error">
          {{ launchError }}
        </div>
      </div>

      <!-- Sticky Footer -->
      <footer class="modal-foot">
        <button
          type="button"
          class="btn"
          @click="handleCopyPrompt"
        >
          复制启动话术（手动运行兜底）
        </button>

        <div class="modal-foot-right">
          <button type="button" class="btn" @click="emit('close')">取消</button>
          <button
            type="button"
            class="btn btn-primary"
            :disabled="launching || !codexStatus?.available"
            @click="handleLaunch"
          >
            <span v-if="launching" class="spinner" aria-hidden="true"></span>
            <span>{{ launching ? "正在拉起 Codex..." : "开始自测（交给本地 Codex）" }}</span>
          </button>
        </div>
      </footer>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  api,
  type AnalyzeDiffResponse,
  type CodexStatusInfo,
  type FsBrowseResponse,
  type LaunchSessionRequest,
  type LiveCodexSession,
  type PreflightResponse,
  type RunListItem,
} from "../api";

const props = defineProps<{
  open: boolean;
  runs: RunListItem[];
}>();

const emit = defineEmits<{
  close: [];
  launched: [session: LiveCodexSession];
  "go-config": [];
  notify: [msg: string];
}>();

const mode = ref<"new" | "rerun">("new");
const title = ref("");
const rerunRunId = ref("");
const reuseCharter = ref(true);
const prdPaths = ref<string[]>([]);
const manualPathInput = ref("");
const prdNotes = ref("");
const caps = ref({ api: true, db: true, ui: true });
const driverOverride = ref("");
const defaultDriver = ref("agent-browser");
const approvalMode = ref<"auto-safe" | "on-request">("auto-safe");

const showBrowser = ref(false);
const fsLoading = ref(false);
const fsError = ref("");
const fsData = ref<FsBrowseResponse | null>(null);

const codexStatus = ref<CodexStatusInfo | null>(null);
const analyzing = ref(false);
const analyzeRes = ref<AnalyzeDiffResponse | null>(null);
const checkingPreflight = ref(false);
const preflightRes = ref<PreflightResponse | null>(null);
const preflightError = ref("");

const launching = ref(false);
const launchError = ref("");

const preflightStripClass = computed(() => {
  if (!preflightRes.value) return "";
  return preflightRes.value.ok ? "is-pass" : "is-fail";
});

const blockedSummary = computed(() => {
  if (!preflightRes.value) return "";
  const fails = preflightRes.value.checks.filter((c) => !c.ok);
  return `阻塞：${fails.map((f) => f.name).join("、")}`;
});

function buildRequest(): LaunchSessionRequest {
  const capList: string[] = [];
  if (caps.value.api) capList.push("api");
  if (caps.value.db) capList.push("db");
  if (caps.value.ui) capList.push("ui");
  if (capList.length === 0) capList.push("api");

  return {
    title: title.value.trim() || undefined,
    mode: mode.value,
    rerunRunId: mode.value === "rerun" ? rerunRunId.value || undefined : undefined,
    reuseCharter: mode.value === "rerun" ? reuseCharter.value : false,
    prdPaths: [...prdPaths.value],
    prdNotes: prdNotes.value,
    capabilities: capList,
    driverOverride: driverOverride.value || undefined,
    approvalMode: approvalMode.value,
  };
}

async function loadInitialState() {
  launchError.value = "";
  if (props.runs.length > 0 && !rerunRunId.value) {
    rerunRunId.value = props.runs[0]!.runId;
  }

  try {
    const [cfg, status] = await Promise.all([
      api.getConfig(),
      api.getCodexStatus(),
    ]);
    codexStatus.value = status;
    defaultDriver.value = cfg.config.browser.driver;
    caps.value = {
      api: true,
      db: cfg.config.database.enabled,
      ui: cfg.config.browser.enabled,
    };
  } catch {
    // ignore
  }

  void runAnalyze();
  void runQuickPreflight();
}

async function runAnalyze() {
  analyzing.value = true;
  try {
    analyzeRes.value = await api.analyzeDiff();
  } catch {
    analyzeRes.value = null;
  } finally {
    analyzing.value = false;
  }
}

async function runQuickPreflight() {
  checkingPreflight.value = true;
  preflightError.value = "";
  try {
    const capList: string[] = [];
    if (caps.value.api) capList.push("api");
    if (caps.value.db) capList.push("db");
    if (caps.value.ui) capList.push("ui");
    if (capList.length === 0) capList.push("api");
    preflightRes.value = await api.runPreflight({
      capabilities: capList,
      driver: driverOverride.value || undefined,
      skipHttp: false,
    });
  } catch (err) {
    preflightRes.value = null;
    preflightError.value = err instanceof Error ? err.message : String(err);
  } finally {
    checkingPreflight.value = false;
  }
}

async function loadDir(target?: string) {
  fsLoading.value = true;
  fsError.value = "";
  try {
    fsData.value = await api.browseFs(target);
  } catch (err) {
    fsError.value = err instanceof Error ? err.message : String(err);
  } finally {
    fsLoading.value = false;
  }
}

function toggleBrowser() {
  showBrowser.value = !showBrowser.value;
  if (showBrowser.value && !fsData.value) {
    void loadDir();
  }
}

function addPath(p: string) {
  const clean = p.trim();
  if (!clean) return;
  if (!prdPaths.value.includes(clean)) {
    prdPaths.value.push(clean);
  }
}

function togglePath(p: string) {
  const idx = prdPaths.value.indexOf(p);
  if (idx >= 0) prdPaths.value.splice(idx, 1);
  else prdPaths.value.push(p);
}

function addManualPath() {
  if (!manualPathInput.value.trim()) return;
  addPath(manualPathInput.value);
  manualPathInput.value = "";
}

async function handleCopyPrompt() {
  try {
    const res = await api.previewPrompt(buildRequest());
    await navigator.clipboard.writeText(res.prompt);
    emit("notify", "已组装完整启动话术并复制到剪贴板");
  } catch (err) {
    emit("notify", err instanceof Error ? err.message : String(err));
  }
}

async function handleLaunch() {
  launching.value = true;
  launchError.value = "";
  try {
    const res = await api.startCodexSession(buildRequest());
    emit("launched", res.session);
  } catch (err) {
    launchError.value = err instanceof Error ? err.message : String(err);
  } finally {
    launching.value = false;
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      void loadInitialState();
    }
  },
);
</script>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 120;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.modal-card {
  width: min(940px, 95vw);
  max-height: 90vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-shadow: 0 20px 50px rgba(15, 23, 42, 0.24);
}

.modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-surface);
}

.modal-head h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.modal-head-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.modal-body {
  flex: 1;
  overflow-y: auto;
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.launch-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.launch-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.field label {
  display: block;
  margin-bottom: 5px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ink-secondary);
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

.seg-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.seg-btn.active {
  background: var(--accent);
  color: #ffffff;
  font-weight: 500;
}

.rerun-box {
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
  border: 1px solid var(--border);
}

.switch-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--ink-primary);
  cursor: pointer;
}

.section-label-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.prd-split {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.prd-pane {
  padding: 12px;
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
  border: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.prd-pane-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.prd-pane-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-primary);
}

.manual-path-row {
  display: flex;
  gap: 6px;
}

.selected-paths {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.path-chip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  border: 1px solid #bfdbfe;
  font-size: 11.5px;
  color: var(--accent);
}

.path-chip-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.path-chip-del {
  border: none;
  background: transparent;
  color: var(--accent);
  font-size: 14px;
  cursor: pointer;
  padding: 0 4px;
}

.fs-browser {
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  overflow: hidden;
}

.fs-browser-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  background: var(--bg-subtle);
  border-bottom: 1px solid var(--border);
}

.fs-cur-path {
  flex: 1;
  min-width: 0;
  font-size: 11.5px;
  color: var(--ink-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fs-entries {
  max-height: 200px;
  overflow-y: auto;
}

.fs-empty {
  padding: 16px;
  text-align: center;
  color: var(--ink-muted);
  font-size: 12px;
}

.fs-entry {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--border);
}

.fs-entry:last-child {
  border-bottom: none;
}

.fs-entry.selected {
  background: var(--accent-soft);
}

.fs-entry-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: transparent;
  text-align: left;
  cursor: pointer;
  padding: 2px 0;
}

.fs-name {
  font-size: 12px;
  color: var(--ink-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.prd-textarea {
  flex: 1;
  resize: vertical;
  min-height: 150px;
}

.diff-summary-box {
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
  border: 1px solid var(--border);
}

.diff-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.repo-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}

.repo-chip {
  padding: 3px 8px;
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  border: 1px solid var(--border);
  font-size: 11.5px;
  color: var(--ink-secondary);
}

.override-grid {
  display: grid;
  grid-template-columns: 1.1fr 1fr 1.1fr;
  gap: 12px;
}

.cap-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  padding: 7px 10px;
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
  border: 1px solid var(--border);
}

.preflight-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--bg-canvas);
}

.preflight-strip.is-pass {
  background: var(--pass-bg);
  border-color: var(--pass-border);
}

.preflight-strip.is-fail {
  background: var(--fail-bg);
  border-color: var(--fail-border);
}

.preflight-strip-left,
.preflight-strip-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.preflight-strip-text {
  font-size: 12.5px;
  color: var(--ink-primary);
}

.launch-error {
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: var(--fail-bg);
  border: 1px solid var(--fail-border);
  color: var(--fail);
  font-size: 13px;
}

.modal-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 18px;
  border-top: 1px solid var(--border);
  background: var(--bg-surface);
}

.modal-foot-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

@media (max-width: 820px) {
  .launch-grid-2,
  .prd-split,
  .override-grid {
    grid-template-columns: 1fr;
  }
}
</style>
