<template>
  <div class="reports-layout">
    <!-- Left Flat Run Rail (Zero Card Squeezing) -->
    <aside class="run-rail" aria-label="历史自测记录">
      <div class="rail-search-wrap">
        <input
          v-model="searchQuery"
          class="input"
          type="search"
          placeholder="搜索需求名或编号"
        />
      </div>

      <div v-if="loadingRuns && codexSessions.length === 0" class="rail-empty">
        加载中...
      </div>
      <div
        v-else-if="filteredRuns.length === 0 && filteredSessions.length === 0"
        class="rail-empty"
      >
        暂无匹配的自测记录
      </div>

      <div v-else class="rail-list">
        <!-- Live Codex Interactive Sessions -->
        <template v-if="filteredSessions.length > 0">
          <div class="rail-group-label">实时执行会话</div>
          <button
            v-for="sess in filteredSessions"
            :key="sess.sessionId"
            type="button"
            class="rail-item"
            :aria-selected="activeSessionId === sess.sessionId"
            @click="openLiveSession(sess.sessionId)"
          >
            <span class="rail-item-title" :title="sess.title">{{ sess.title }}</span>
            <span class="rail-item-meta">
              <span class="rail-status" :class="sessionStatusTone(sess.status)">
                {{ sessionStatusLabel(sess.status) }}
              </span>
              <span class="rail-time num">
                {{ sess.disk.linkedRound || (sess.mode === "rerun" ? "复测" : "新轮次") }} · {{ formatShortDate(sess.updatedAt) }}
              </span>
            </span>
          </button>
        </template>

        <!-- Historical Runs -->
        <template v-if="filteredRuns.length > 0">
          <div v-if="filteredSessions.length > 0" class="rail-group-label">
            历史自测报告
          </div>
          <button
            v-for="item in filteredRuns"
            :key="item.runId"
            type="button"
            class="rail-item"
            :aria-selected="!activeSessionId && selectedRunId === item.runId"
            @click="selectRun(item.runId)"
          >
            <span class="rail-item-title" :title="item.title">{{ item.title }}</span>
            <span class="rail-item-meta">
              <span
                class="rail-status"
                :class="conclusionTone[item.recommendation]"
                :title="item.latestConclusionDetail || item.latestConclusion"
              >
                {{ item.latestConclusion }}
              </span>
              <span v-if="item.uncardedFailures.length" class="st-fail">失败待归并</span>
              <span v-else-if="!item.defectSummary.complete" class="st-fail">缺陷分类待核对</span>
              <span v-else-if="item.defectSummary.total" class="rail-time num">{{ item.defectSummary.total }} 个产品缺陷</span>
              <span v-else-if="item.coreRiskCount" class="rail-time num">{{ item.coreRiskCount }} 项核心验证受阻</span>
            </span>
            <span class="rail-item-meta rail-time" :title="item.delivery.reason">
              <span>{{ item.executionStatus || item.latestRound }} · {{ formatShortDate(item.latestStartedAt) }}</span>
              <span>{{ item.delivery.label }}</span>
            </span>
          </button>
        </template>
      </div>
    </aside>

    <!-- Main Right Reading Canvas -->
    <section class="report-canvas">
      <LiveRunConsole
        v-if="activeSession"
        :key="activeSession.sessionId"
        :session-id="activeSession.sessionId"
        :initial-session="activeSession"
        @updated="onSessionUpdated"
        @open-report="openReportFromSession"
        @notify="(m) => emit('notify', m)"
      />

      <div
        v-else-if="!loadingRuns && runs.length === 0 && codexSessions.length === 0"
        class="empty-state"
      >
        <div class="empty-inner">
          <h1 class="page-h1">还没有自测记录</h1>
          <p class="empty-desc">
            先确认「配置与体检」就绪，然后点击「新建自测」指定 PRD，直接交给本地 Codex 开始黑盒测试。
          </p>
          <div class="empty-actions">
            <button type="button" class="btn btn-primary" @click="launchModalOpen = true">
              + 新建自测
            </button>
            <button type="button" class="btn btn-ghost" @click="emit('go-config')">
              前往配置与体检
            </button>
            <button type="button" class="btn btn-ghost" @click="copyStarterPrompt">
              复制启动话术
            </button>
          </div>
        </div>
      </div>

      <div v-else-if="loadingDetail" class="canvas-loading">加载报告与证据...</div>

      <div v-else-if="detail" ref="contentScrollEl" class="report-scroll">
        <div class="report-inner">
          <!-- Masthead -->
          <header class="report-head">
            <div class="report-head-left">
              <h1 class="page-h1">{{ detail.title }}</h1>
              <p class="report-meta-line">
                <span>测试时间：{{ formatDateOnly(detail.activeRound.startedAt) }}</span>
                <span v-if="detail.runFile.env">环境：<code class="mono">{{ detail.runFile.env }}</code></span>
                <span :class="detail.activeRound.status === 'cleaned' ? 'st-pass' : 'st-warn'">
                  数据：{{ roundStatusLabel(detail.activeRound.status) }}
                </span>
              </p>
            </div>

            <div class="report-head-actions">
              <div class="segmented" role="group" aria-label="轮次切换">
                <button
                  v-for="r in detail.runFile.rounds"
                  :key="r.round"
                  type="button"
                  class="segmented-item"
                  :aria-pressed="activeRoundName === r.round && subTab !== 'compare'"
                  @click="switchRound(r.round)"
                >
                  {{ r.round }}
                </button>
                <button
                  v-if="detail.compare"
                  type="button"
                  class="segmented-item"
                  :aria-pressed="subTab === 'compare'"
                  @click="subTab = 'compare'"
                >
                  对比
                </button>
              </div>

              <button
                type="button"
                class="btn btn-ghost"
                @click="launchModalOpen = true"
              >
                发起复测
              </button>

              <button
                type="button"
                class="btn btn-primary"
                @click="exportModalOpen = true"
              >
                导出 / 分享
              </button>
            </div>
          </header>

          <!-- Verdict Summary Strip -->
          <section class="verdict-strip" :class="`tone-${conclusionTone[detail.recommendation]}`">
            <div class="verdict-strip-copy">
              <h2 class="verdict-strip-title">{{ detail.latestConclusion }}</h2>
              <p v-if="detail.executionStatus" class="execution-status">
                {{ detail.executionStatus }}
                <span v-if="detail.previousConclusion"> · {{ detail.previousConclusion }}</span>
              </p>
              <p>{{ detail.latestConclusionDetail }}</p>
              <p v-if="detail.reviewNote">{{ detail.reviewNote }}</p>
              <p v-if="detail.verifiedScope" class="verified-scope">
                已验证{{ detail.verifiedScope }}，未发现异常。
              </p>
              <button
                v-if="detail.activeRound.amendments?.length"
                type="button"
                class="btn-accent-text"
                style="padding-left: 0; margin-top: 6px"
                @click="showAmendments = !showAmendments"
              >
                {{ detail.activeRound.amendments.length }} 条同轮更正记录（{{ showAmendments ? "收起" : "展开" }}）
              </button>
            </div>

            <div v-if="productDefectCount || detail.coreRiskCount" class="verdict-strip-nums">
              <button v-if="productDefectCount" type="button" class="stat-col" @click="goOverview('defects')">
                <span class="stat-val">{{ productDefectCount }}</span>
                <span class="stat-lbl">产品缺陷</span>
              </button>
              <button v-if="detail.coreRiskCount" type="button" class="stat-col" @click="goOverview('risks')">
                <span class="stat-val">{{ detail.coreRiskCount }}</span>
                <span class="stat-lbl">核心验证受阻</span>
              </button>
            </div>
          </section>

          <aside v-if="detail.cleanupWarning" role="alert" class="cleanup-warning">
            <strong>{{ detail.cleanupWarning }}</strong>
            <button v-if="subTab !== 'cleanup'" type="button" class="btn-accent-text" @click="subTab = 'cleanup'">
              查看清理账本
            </button>
          </aside>

          <DeliveryReview
            :key="detail.delivery.revision"
            :run-id="detail.runFile.runId"
            :round="detail.activeRound.round"
            :delivery="detail.delivery"
            @notify="(msg) => emit('notify', msg)"
            @refresh="reloadCurrentRun"
          />

          <!-- Expandable Amendments -->
          <div v-if="showAmendments && detail.activeRound.amendments?.length" class="amendment-list">
            <div v-for="a in detail.activeRound.amendments" :key="a.id" class="amendment-row">
              <strong class="mono">{{ a.id }}</strong>
              <span>{{ a.conclusion }} · {{ a.note }}</span>
              <button
                v-if="a.ref"
                type="button"
                class="btn-accent-text mono"
                @click="openDrawer(a.ref)"
              >
                {{ a.ref }}
              </button>
            </div>
          </div>

          <!-- Underline Sub-tabs -->
          <nav class="subtabs" aria-label="报告视图">
            <button
              type="button"
              class="subtab"
              :aria-selected="subTab === 'overview'"
              @click="subTab = 'overview'"
            >
              决策总览
            </button>
            <button
              type="button"
              class="subtab"
              :aria-selected="subTab === 'details'"
              @click="goDetails()"
            >
              执行明细
            </button>
            <button
              type="button"
              class="subtab"
              :aria-selected="subTab === 'evidence'"
              @click="goEvidence('files')"
            >
              证据中心
            </button>
            <button
              type="button"
              class="subtab"
              :aria-selected="subTab === 'cleanup'"
              @click="subTab = 'cleanup'"
            >
              数据与清理
            </button>
            <button
              v-if="detail.charterMarkdown"
              type="button"
              class="subtab"
              :aria-selected="subTab === 'charter'"
              @click="subTab = 'charter'"
            >
              自测清单
            </button>
          </nav>

          <!-- Tab Content -->
          <DecisionOverviewTab
            v-if="subTab === 'overview'"
            ref="overviewTab"
            :detail="detail"
            @open-file="openDrawer"
            @go-details="goDetails"
            @go-visual="goEvidence('visual')"
            @go-cleanup="subTab = 'cleanup'"
            @notify="(m) => emit('notify', m)"
          />

          <ExecutionDetailsTab
            v-else-if="subTab === 'details'"
            :detail="detail"
            :initial-layer="detailsInitialLayer"
            @open-file="openDrawer"
            @go-defect="goOverview('defects', $event)"
            @go-visual="goEvidence('visual')"
            @go-cleanup="subTab = 'cleanup'"
          />

          <EvidenceCenterTab
            v-else-if="subTab === 'evidence'"
            :detail="detail"
            :initial-view="evidenceInitialView"
            @open-file="openDrawer"
            @open-lightbox="openLightbox"
            @open-dual-lightbox="openDualLightbox"
            @reload="reloadCurrentRun"
          />

          <DataCleanupTab
            v-else-if="subTab === 'cleanup'"
            :detail="detail"
            :marking-cleaned="markingCleaned"
            @open-file="openDrawer"
            @copy-sql="copyCleanupSql"
            @mark-cleaned="handleMarkCleaned"
          />

          <section v-else-if="subTab === 'charter'" class="charter-sheet">
            <div class="md-body" v-html="renderedCharter"></div>
          </section>

          <section v-else-if="subTab === 'compare' && detail.compare" class="compare-sheet">
            <h2 class="sec-h2" style="margin: 0 0 14px">多轮执行与浏览器驱动对比</h2>
            <div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>轮次</th>
                    <th>驱动</th>
                    <th>耗时</th>
                    <th>UI 通过率</th>
                    <th>重试</th>
                    <th>登录失败</th>
                    <th>登记记录</th>
                    <th>备注</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in detail.compare.rows" :key="row.round">
                    <td class="mono"><strong>{{ row.round }}</strong></td>
                    <td class="mono">{{ row.driver }}</td>
                    <td class="mono">{{ row.durationSec != null ? `${row.durationSec}s` : "-" }}</td>
                    <td class="mono">{{ row.stepSuccessRate }}</td>
                    <td class="mono">{{ row.uiStepsRetries ?? "-" }}</td>
                    <td class="mono">{{ row.authFailures ?? "-" }}</td>
                    <td class="mono">{{ row.recordsCount }}</td>
                    <td>{{ row.notes || "-" }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    </section>

    <!-- Modals & Drawers -->
    <ExportModal
      v-if="exportModalOpen && detail"
      :run-id="detail.runFile.runId"
      :round="detail.activeRound.round"
      @close="closeExport"
      @notify="(m) => emit('notify', m)"
    />

    <LaunchTestModal
      :open="launchModalOpen"
      :runs="runs"
      @close="launchModalOpen = false"
      @go-config="emit('go-config')"
      @launched="onSessionLaunched"
      @notify="(m) => emit('notify', m)"
    />

    <EvidenceDrawer
      v-if="drawerOpen && detail"
      :open="drawerOpen"
      :run-id="detail.runFile.runId"
      :rel-path="drawerRelPath"
      :all-json-files="allJsonFiles"
      @close="drawerOpen = false"
      @lightbox="openLightbox"
    />

    <!-- Single Image Lightbox -->
    <div
      v-if="lightboxPath && detail"
      class="lightbox-backdrop"
      @click.self="lightboxPath = ''"
    >
      <div class="lightbox-panel">
        <div class="lightbox-bar">
          <span class="mono">{{ lightboxPath }}</span>
          <div class="lightbox-controls">
            <button type="button" class="btn-accent-text" @click="stepLightbox(-1)">上一张</button>
            <button type="button" class="btn-accent-text" @click="stepLightbox(1)">下一张</button>
            <button type="button" class="btn-accent-text" @click="lightboxPath = ''">关闭 (Esc)</button>
          </div>
        </div>
        <div class="lightbox-stage">
          <img
            :src="api.runFileUrl(detail.runFile.runId, lightboxPath)"
            :alt="lightboxPath"
          />
        </div>
      </div>
    </div>

    <!-- Dual-Viewport Lightbox -->
    <div
      v-if="dualLightboxPair && detail"
      class="lightbox-backdrop"
      @click.self="dualLightboxPair = null"
    >
      <div class="lightbox-panel dual-panel">
        <div class="lightbox-bar">
          <strong>{{ dualLightboxPair.state }} · 双视口对比</strong>
          <button type="button" class="btn-accent-text" @click="dualLightboxPair = null">关闭 (Esc)</button>
        </div>
        <div class="dual-grid">
          <div>
            <div class="dual-cap mono">{{ dualLightboxPair.leftViewport }} · {{ dualLightboxPair.leftLabel }}</div>
            <img :src="api.runFileUrl(detail.runFile.runId, dualLightboxPair.leftPath)" :alt="dualLightboxPair.leftLabel" />
          </div>
          <div>
            <div class="dual-cap mono">{{ dualLightboxPair.rightViewport }} · {{ dualLightboxPair.rightLabel }}</div>
            <img :src="api.runFileUrl(detail.runFile.runId, dualLightboxPair.rightPath)" :alt="dualLightboxPair.rightLabel" />
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { marked } from "marked";
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import {
  api,
  type EvidenceFileItem,
  type LiveCodexSession,
  type RunDetailResponse,
  type RunListItem,
  type VisualComparisonItem,
} from "../api";
import DataCleanupTab from "../components/DataCleanupTab.vue";
import DecisionOverviewTab from "../components/DecisionOverviewTab.vue";
import DeliveryReview from "../components/DeliveryReview.vue";
import EvidenceCenterTab from "../components/EvidenceCenterTab.vue";
import EvidenceDrawer from "../components/EvidenceDrawer.vue";
import ExecutionDetailsTab from "../components/ExecutionDetailsTab.vue";
import ExportModal from "../components/ExportModal.vue";
import LaunchTestModal from "../components/LaunchTestModal.vue";
import LiveRunConsole from "../components/LiveRunConsole.vue";

const props = defineProps<{
  launchTrigger?: number;
}>();

const emit = defineEmits<{
  "go-config": [];
  notify: [msg: string];
}>();

const runs = ref<RunListItem[]>([]);
const codexSessions = ref<LiveCodexSession[]>([]);
const activeSessionId = ref("");
const launchModalOpen = ref(false);
const exportModalOpen = ref(false);
const loadingRuns = ref(true);
const searchQuery = ref("");
const selectedRunId = ref("");
const activeRoundName = ref("");
const detail = ref<RunDetailResponse | null>(null);
const productDefectCount = computed(() =>
  detail.value?.defectSummary.complete ? detail.value.defectSummary.total : undefined,
);
const loadingDetail = ref(false);
const subTab = ref<
  "overview" | "details" | "evidence" | "cleanup" | "charter" | "compare"
>("overview");
const overviewTab = ref<InstanceType<typeof DecisionOverviewTab> | null>(null);
const detailsInitialLayer = ref("");
const evidenceInitialView = ref<"files" | "visual">("files");
const contentScrollEl = ref<HTMLElement | null>(null);

const showAmendments = ref(false);
const markingCleaned = ref(false);

const drawerOpen = ref(false);
const drawerRelPath = ref("");
const lightboxPath = ref("");
const dualLightboxPair = ref<VisualComparisonItem | null>(null);

watch(
  () => props.launchTrigger,
  (v) => {
    if (v && v > 0) launchModalOpen.value = true;
  },
);

const starterPrompt = `请使用 selftest skill，对当前仓库分支执行提测前自测。
你只扮演独立测试工程师，严禁修改任何业务源码或已有单测。

【需求 / PRD 要点】
<在此粘贴需求要点>

【要求】
1. 先按阶段 0 和阶段 1 跑通预检、diff 分析与预期检查，生成 charter.md；
2. 生成 charter.md 后暂停等待我确认清单（人工闸门 1）。`;

const filteredSessions = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return codexSessions.value;
  return codexSessions.value.filter(
    (s) =>
      s.title.toLowerCase().includes(q) ||
      s.sessionId.toLowerCase().includes(q) ||
      (s.disk.linkedRunId || "").toLowerCase().includes(q),
  );
});

const activeSession = computed(
  () =>
    codexSessions.value.find((s) => s.sessionId === activeSessionId.value) ??
    null,
);

const filteredRuns = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return runs.value;
  return runs.value.filter(
    (r) =>
      r.title.toLowerCase().includes(q) ||
      r.runId.toLowerCase().includes(q) ||
      r.slug.toLowerCase().includes(q),
  );
});

const allImages = computed(() =>
  (detail.value?.evidenceFiles ?? []).filter((f) => f.category === "image"),
);

const allJsonFiles = computed<EvidenceFileItem[]>(() =>
  (detail.value?.evidenceFiles ?? []).filter((f) =>
    f.name.toLowerCase().endsWith(".json"),
  ),
);

const renderedCharter = computed(() => {
  if (!detail.value?.charterMarkdown) return "";
  return marked.parse(detail.value.charterMarkdown, { async: false }) as string;
});

const lightboxIndex = computed(() =>
  allImages.value.findIndex((i) => i.relPath === lightboxPath.value),
);

const conclusionTone: Record<RunListItem["recommendation"], string> = {
  block: "fail",
  conditional: "warn",
  review: "warn",
  pass: "pass",
  pending: "info",
};

function roundStatusLabel(s: string): string {
  if (s === "cleaned") return "已清理";
  if (s === "closed") return "待清理";
  return "进行中";
}

function formatShortDate(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(5, 10);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}/${dd}`;
}

function formatDateOnly(iso: string): string {
  return iso ? iso.slice(0, 10) : "-";
}

async function goOverview(section: "defects" | "risks", defectId?: string) {
  subTab.value = "overview";
  await nextTick();
  overviewTab.value?.jumpToSection(section, defectId);
}

function goDetails(layer?: string) {
  detailsInitialLayer.value = layer ?? "";
  subTab.value = "details";
  contentScrollEl.value?.scrollTo({ top: 0 });
}

function goEvidence(view: "files" | "visual") {
  evidenceInitialView.value = view;
  subTab.value = "evidence";
  contentScrollEl.value?.scrollTo({ top: 0 });
}

function resolveLinkPath(target: string): string {
  const clean = target.replace(/^\.\//, "");
  if (clean.includes("/")) return clean;
  const round = detail.value?.activeRound.round || "R1";
  const match = detail.value?.evidenceFiles.find((f) => f.name === clean);
  if (match) return match.relPath;
  if (
    clean.startsWith("report-") ||
    clean.startsWith("details-") ||
    clean.startsWith("cleanup-") ||
    clean === "charter.md" ||
    clean === "run.json"
  ) {
    return clean;
  }
  const att = detail.value?.roundAttachments.find((a) => a.name === clean);
  if (att) return att.relPath;
  return `evidence/${round}/${clean}`;
}

function openDrawer(relPath: string) {
  drawerRelPath.value = resolveLinkPath(relPath);
  drawerOpen.value = true;
}

function openLightbox(relPath: string) {
  dualLightboxPair.value = null;
  lightboxPath.value = resolveLinkPath(relPath);
}

function openDualLightbox(pair: VisualComparisonItem) {
  lightboxPath.value = "";
  dualLightboxPair.value = pair;
}

function stepLightbox(delta: number) {
  const imgs = allImages.value;
  if (imgs.length === 0) return;
  const cur = lightboxIndex.value;
  const next = (cur + delta + imgs.length) % imgs.length;
  lightboxPath.value = imgs[next]!.relPath;
}

function sessionStatusLabel(s: LiveCodexSession["status"]): string {
  const map: Record<LiveCodexSession["status"], string> = {
    starting: "启动中",
    running: "执行中",
    waiting_approval: "待审批",
    waiting_gate1: "待闸门1",
    waiting_user: "待回复",
    completed: "已完成",
    interrupted: "已中断",
    error: "异常",
  };
  return map[s];
}

function sessionStatusTone(s: LiveCodexSession["status"]): string {
  if (s === "completed") return "pass";
  if (s === "error" || s === "interrupted") return "fail";
  if (s === "waiting_approval" || s === "waiting_user") return "warn";
  return "info";
}

function openLiveSession(sessionId: string) {
  activeSessionId.value = sessionId;
}

function onSessionLaunched(session: LiveCodexSession) {
  launchModalOpen.value = false;
  codexSessions.value = [
    session,
    ...codexSessions.value.filter((s) => s.sessionId !== session.sessionId),
  ];
  activeSessionId.value = session.sessionId;
  emit("notify", "已拉起本地 Codex 开始自测");
}

function onSessionUpdated(updated: LiveCodexSession) {
  const idx = codexSessions.value.findIndex((s) => s.sessionId === updated.sessionId);
  const prevReportExists = idx >= 0 ? codexSessions.value[idx]!.disk.reportExists : false;
  if (idx >= 0) codexSessions.value[idx] = updated;
  else codexSessions.value.unshift(updated);
  if (updated.disk.reportExists && !prevReportExists) void loadRuns(true);
}

async function openReportFromSession(runId: string, round?: string) {
  await loadRuns(true);
  activeSessionId.value = "";
  await selectRun(runId, round);
}

async function loadSessions() {
  try {
    const res = await api.listCodexSessions();
    codexSessions.value = res.sessions;
  } catch {
    // ignore
  }
}

async function loadRuns(silent = false) {
  if (!silent) loadingRuns.value = true;
  try {
    const res = await api.listRuns();
    runs.value = res.runs;
    if (runs.value.length > 0 && !selectedRunId.value && !activeSessionId.value) {
      await selectRun(runs.value[0]!.runId);
    }
  } finally {
    if (!silent) loadingRuns.value = false;
  }
}

async function selectRun(runId: string, round?: string) {
  activeSessionId.value = "";
  selectedRunId.value = runId;
  loadingDetail.value = true;
  showAmendments.value = false;
  try {
    const res = await api.getRunDetail(runId, round);
    detail.value = res;
    activeRoundName.value = res.activeRound.round;
    if (subTab.value === "compare" && !res.compare) subTab.value = "overview";
    contentScrollEl.value?.scrollTo({ top: 0 });
  } finally {
    loadingDetail.value = false;
  }
}

async function switchRound(round: string) {
  if (!detail.value) return;
  if (subTab.value === "compare") subTab.value = "overview";
  await selectRun(detail.value.runFile.runId, round);
}

async function reloadCurrentRun() {
  if (!detail.value) return;
  await selectRun(detail.value.runFile.runId, detail.value.activeRound.round);
  await loadRuns(true);
}

async function closeExport(refresh = false) {
  exportModalOpen.value = false;
  if (!refresh) return;
  try {
    await reloadCurrentRun();
  } catch (err) {
    emit("notify", `工作台刷新失败，请重新加载页面。 ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function copyCleanupSql() {
  if (!detail.value?.cleanupSql || detail.value.cleanupWarning) return;
  await navigator.clipboard.writeText(detail.value.cleanupSql);
  emit("notify", "清理 SQL 已复制到剪贴板");
}

async function handleMarkCleaned() {
  if (!detail.value?.cleanupSql || detail.value.cleanupWarning) return;
  markingCleaned.value = true;
  try {
    await api.markCleaned(detail.value.runFile.runId, detail.value.activeRound.round);
    await reloadCurrentRun();
    emit("notify", `已标记 ${detail.value.activeRound.round} 数据已清理`);
  } catch (err) {
    emit("notify", err instanceof Error ? err.message : String(err));
  } finally {
    markingCleaned.value = false;
  }
}

async function copyStarterPrompt() {
  await navigator.clipboard.writeText(starterPrompt);
  emit("notify", "已复制启动话术");
}

function onKeyDown(e: KeyboardEvent) {
  if (e.key === "Escape") {
    if (exportModalOpen.value) exportModalOpen.value = false;
    else if (lightboxPath.value) lightboxPath.value = "";
    else if (dualLightboxPair.value) dualLightboxPair.value = null;
    else if (drawerOpen.value) drawerOpen.value = false;
  } else if (lightboxPath.value && e.key === "ArrowLeft") {
    stepLightbox(-1);
  } else if (lightboxPath.value && e.key === "ArrowRight") {
    stepLightbox(1);
  }
}

onMounted(() => {
  void loadSessions();
  void loadRuns();
  window.addEventListener("keydown", onKeyDown);
});

onUnmounted(() => {
  window.removeEventListener("keydown", onKeyDown);
});
</script>

<style scoped>
.reports-layout {
  display: grid;
  grid-template-columns: 280px minmax(0, 1fr);
  height: 100%;
  overflow: hidden;
}

.run-rail {
  background: var(--surface-subtle);
  border-right: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.rail-search-wrap {
  padding: 14px 16px;
  border-bottom: 1px solid var(--line);
  flex-shrink: 0;
}

.rail-empty {
  padding: 24px 16px;
  font-size: var(--text-sm);
  color: var(--ink-3);
}

.rail-list {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}

.rail-group-label {
  padding: 10px 16px 6px;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink-3);
  border-bottom: 1px solid var(--line);
}

.rail-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  padding: 14px 16px;
  border: none;
  border-bottom: 1px solid var(--line);
  border-left: 3px solid transparent;
  background: transparent;
  text-align: left;
  transition: background-color 160ms var(--ease), border-color 160ms var(--ease);
}

.rail-item:hover {
  background: var(--surface-hover);
}

.rail-item[aria-selected="true"] {
  background: var(--surface);
  border-left-color: var(--accent);
}

.rail-item-title {
  font-size: var(--text-body);
  font-weight: 600;
  color: var(--ink);
  line-height: 1.38;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.rail-item-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: var(--text-sm);
}

.rail-status {
  font-weight: 600;
  white-space: nowrap;
}

.rail-status.fail { color: var(--fail); }
.rail-status.pass { color: var(--pass); }
.rail-status.warn { color: var(--warn); }
.rail-status.info { color: var(--info); }

.rail-time {
  color: var(--ink-3);
}

/* Right Canvas */
.report-canvas {
  background: var(--surface);
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.report-scroll {
  flex: 1;
  overflow-y: auto;
}

.report-inner {
  max-width: 1080px;
  margin: 0 auto;
  padding: 32px 40px 64px;
}

.empty-state,
.canvas-loading {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px;
  color: var(--ink-3);
}

.empty-inner {
  max-width: 520px;
}

.empty-desc {
  margin: 8px 0 20px;
  color: var(--ink-2);
}

.empty-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.report-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px 24px;
  margin-bottom: 20px;
}

.report-head-left {
  flex: 1 1 360px;
  min-width: 0;
}

.page-h1 {
  margin: 0 0 8px;
  font-size: 26px;
  font-weight: 700;
  line-height: 1.22;
  letter-spacing: -0.025em;
  color: var(--ink);
}

.report-meta-line {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  font-size: var(--text-sm);
  color: var(--ink-3);
}

.report-meta-line code {
  color: var(--ink-2);
  overflow-wrap: anywhere;
}

.report-head-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

/* Verdict Summary Strip */
.verdict-strip {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 28px;
  padding: 20px 24px;
  margin-bottom: 24px;
  background: var(--bg);
  border-top: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
  align-items: center;
}

.verdict-strip.tone-fail { background: var(--fail-bg); }
.verdict-strip.tone-pass { background: var(--pass-bg); }
.verdict-strip.tone-warn { background: var(--warn-bg); }

.verdict-strip-copy {
  padding-left: 16px;
  border-left: 3px solid var(--info);
}

.verdict-strip.tone-fail .verdict-strip-copy { border-left-color: var(--fail); }
.verdict-strip.tone-pass .verdict-strip-copy { border-left-color: var(--pass); }
.verdict-strip.tone-warn .verdict-strip-copy { border-left-color: var(--warn); }

.verdict-strip-title {
  margin: 0 0 4px;
  font-size: var(--text-h);
  font-weight: 700;
  color: var(--ink);
}

.verdict-strip.tone-fail .verdict-strip-title { color: var(--fail); }
.verdict-strip.tone-pass .verdict-strip-title { color: var(--pass); }
.verdict-strip.tone-warn .verdict-strip-title { color: var(--warn); }

.verdict-strip-copy p {
  margin: 0;
  font-size: var(--text-body);
  color: var(--ink);
  overflow-wrap: anywhere;
}

.verdict-strip-copy .execution-status {
  margin-bottom: 4px;
  font-size: var(--text-sm);
  color: var(--ink-2);
}

.verdict-strip-copy .verified-scope {
  margin-top: 6px;
  font-size: var(--text-sm);
  color: var(--ink-2);
}

.cleanup-warning {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 12px;
  margin: -12px 0 22px;
  padding: 10px 16px;
  color: var(--fail);
  background: var(--fail-bg);
  border-left: 3px solid var(--fail);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}

.verdict-strip-nums {
  display: flex;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
}

.stat-col {
  display: flex;
  flex-direction: column;
  flex: 1 0 auto;
  padding: 10px 14px;
  background: transparent;
  border: none;
  cursor: pointer;
}

.stat-col:is(:hover, :focus-visible) .stat-lbl {
  color: var(--accent);
  text-decoration: underline;
}

.stat-col + .stat-col {
  border-left: 1px solid var(--line);
}

.stat-val {
  font-size: var(--text-h);
  font-weight: 700;
  line-height: 1.2;
  color: var(--ink);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.stat-lbl {
  margin-top: 4px;
  font-size: var(--text-sm);
  color: var(--ink-3);
  white-space: nowrap;
}

.amendment-list {
  margin-bottom: 20px;
  padding: 12px 16px;
  background: var(--bg);
  border-left: 3px solid var(--accent);
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: var(--text-sm);
}

.amendment-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.subtabs {
  display: flex;
  align-items: center;
  gap: 4px;
  border-bottom: 1px solid var(--line);
  margin-bottom: 24px;
  overflow-x: auto;
}

.subtab {
  position: relative;
  padding: 10px 16px;
  border: none;
  background: transparent;
  color: var(--ink-2);
  font-size: var(--text-body);
  font-weight: 500;
  white-space: nowrap;
  transition: color 160ms var(--ease);
}

.subtab:hover {
  color: var(--ink);
}

.subtab[aria-selected="true"] {
  color: var(--ink);
  font-weight: 600;
}

.subtab[aria-selected="true"]::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 2px;
  background: var(--accent);
}

.sec-h2 {
  font-size: var(--text-h);
  font-weight: 600;
}

/* Lightbox */
.lightbox-backdrop {
  position: fixed;
  inset: 0;
  z-index: 200;
  background: rgba(17, 24, 28, 0.82);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}

.lightbox-panel {
  width: min(960px, 100%);
  background: var(--surface);
  border-radius: var(--radius-lg);
  overflow: hidden;
  border: 1px solid var(--line-strong);
}

.lightbox-panel.dual-panel {
  width: min(1240px, 100%);
}

.lightbox-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--line);
  font-size: var(--text-sm);
}

.lightbox-controls {
  display: inline-flex;
  gap: 6px;
}

.lightbox-stage {
  padding: 20px;
  background: var(--bg);
  display: flex;
  justify-content: center;
}

.lightbox-stage img {
  max-width: 100%;
  max-height: 76vh;
  border: 1px solid var(--line);
}

.dual-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  padding: 16px;
  background: var(--bg);
}

.dual-cap {
  font-size: var(--text-sm);
  color: var(--ink-2);
  margin-bottom: 8px;
}

.dual-grid img {
  width: 100%;
  max-height: 72vh;
  object-fit: contain;
  border: 1px solid var(--line);
  background: var(--surface);
}

@media (max-width: 1024px) {
  .reports-layout {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
  }

  .run-rail {
    border-right: none;
    border-bottom: 1px solid var(--line);
    max-width: 100%;
  }

  .rail-list {
    flex-direction: row;
    overflow-x: auto;
    overflow-y: hidden;
  }

  .rail-group-label {
    display: none;
  }

  .rail-item {
    flex: 0 0 220px;
    border-bottom: none;
    border-right: 1px solid var(--line);
  }
}

@media (max-width: 768px) {
  .report-inner {
    padding: 20px 16px 48px;
  }

  .page-h1 {
    font-size: 22px;
  }

  .verdict-strip {
    grid-template-columns: minmax(0, 1fr);
    padding: 16px;
    gap: 16px;
  }

  .stat-col {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
  }
}
</style>
