<template>
  <div class="reports-layout">
    <!-- Left Sidebar: Launch CTA + Live Codex Sessions + Run history -->
    <aside class="runs-sidebar">
      <div class="sidebar-top">
        <button
          type="button"
          class="btn btn-primary launch-cta-btn"
          @click="launchModalOpen = true"
        >
          + 新建自测
        </button>
        <input
          v-model="searchQuery"
          class="input"
          type="search"
          placeholder="搜索需求名或 runId..."
        />
      </div>

      <div v-if="loadingRuns && codexSessions.length === 0" class="sidebar-empty">
        加载中...
      </div>
      <div
        v-else-if="filteredRuns.length === 0 && filteredSessions.length === 0"
        class="sidebar-empty"
      >
        暂无匹配的自测记录
      </div>

      <div v-else class="runs-list">
        <!-- Live / Recent Codex Interactive Sessions -->
        <template v-if="filteredSessions.length > 0">
          <div class="sidebar-group-label">实时执行会话</div>
          <button
            v-for="sess in filteredSessions"
            :key="sess.sessionId"
            type="button"
            class="run-item session-item"
            :class="{ active: activeSessionId === sess.sessionId }"
            @click="openLiveSession(sess.sessionId)"
          >
            <div class="run-item-title" :title="sess.title">
              {{ sess.title }}
            </div>
            <div class="run-item-status-row">
              <span
                class="badge run-item-badge"
                :class="sessionStatusTone(sess.status)"
              >
                <span
                  v-if="sess.status === 'running' || sess.status === 'starting'"
                  class="mini-pulse"
                ></span>
                {{ sessionStatusLabel(sess.status) }}
              </span>
              <span class="run-item-rounds mono">
                {{ sess.disk.linkedRound || (sess.mode === "rerun" ? "复测" : "新轮次") }}
              </span>
            </div>
            <div class="run-item-meta">
              <span class="mono">{{ sess.disk.linkedRunId || sess.sessionId }}</span>
              <span class="run-item-time">{{ formatTime(sess.updatedAt) }}</span>
            </div>
          </button>
        </template>

        <!-- Historical / Completed Runs -->
        <template v-if="filteredRuns.length > 0">
          <div v-if="filteredSessions.length > 0" class="sidebar-group-label">
            历史自测报告
          </div>
          <button
            v-for="item in filteredRuns"
            :key="item.runId"
            type="button"
            class="run-item"
            :class="{ active: !activeSessionId && selectedRunId === item.runId }"
            @click="selectRun(item.runId)"
          >
            <div class="run-item-title" :title="item.title">
              {{ item.title }}
            </div>
            <div class="run-item-status-row">
              <span
                class="badge run-item-badge"
                :class="conclusionTone(item.latestConclusion)"
                :title="item.latestConclusionDetail || item.latestConclusion"
              >
                {{ item.latestConclusion }}
              </span>
              <span class="run-item-rounds mono">
                {{ item.latestRound }} · 共{{ item.roundsCount }}轮
              </span>
            </div>
            <div class="run-item-meta">
              <span class="mono">{{ item.runId }}</span>
              <span class="run-item-time">{{ formatTime(item.latestStartedAt) }}</span>
            </div>
          </button>
        </template>
      </div>
    </aside>

    <!-- Main Right Reading Area -->
    <section class="reports-main">
      <!-- Live Codex Execution Console (when a live session is selected) -->
      <LiveRunConsole
        v-if="activeSession"
        :key="activeSession.sessionId"
        :session-id="activeSession.sessionId"
        :initial-session="activeSession"
        @updated="onSessionUpdated"
        @open-report="openReportFromSession"
        @notify="(m) => emit('notify', m)"
      />

      <!-- Empty state when no runs and no sessions exist -->
      <div
        v-else-if="!loadingRuns && runs.length === 0 && codexSessions.length === 0"
        class="empty-hero"
      >
        <div class="empty-card panel">
          <h2>还没有自测记录</h2>
          <p class="empty-desc">
            先确认「配置与体检」全部绿灯，然后点击下方「发起第一轮自测」即可指定 PRD 并直接交给本地 Codex 开始测试。
          </p>
          <div class="empty-actions">
            <button
              type="button"
              class="btn btn-primary"
              @click="launchModalOpen = true"
            >
              + 发起第一轮自测
            </button>
            <button type="button" class="btn" @click="emit('go-config')">
              前往配置与体检
            </button>
            <button type="button" class="btn btn-ghost" @click="copyStarterPrompt">
              复制启动话术
            </button>
          </div>
        </div>
      </div>

      <div v-else-if="loadingDetail" class="main-loading">加载报告与证据...</div>

      <template v-else-if="detail">
        <!-- Sticky Report Header -->
        <header class="detail-header">
          <div class="detail-inner">
            <div class="detail-title-row">
              <div class="detail-title-block">
                <h1 class="detail-title">{{ detail.title }}</h1>
                <div class="detail-subtitle mono">
                  <span>runId: {{ detail.runFile.runId }}</span>
                  <span>分支: {{ detail.runFile.branch }}</span>
                  <span>环境: {{ detail.runFile.env }}</span>
                </div>
              </div>

              <div class="round-pills">
                <button
                  v-for="r in detail.runFile.rounds"
                  :key="r.round"
                  type="button"
                  class="round-pill"
                  :class="{ active: activeRoundName === r.round && subTab !== 'compare' }"
                  @click="switchRound(r.round)"
                >
                  <span class="mono">{{ r.round }}</span>
                  <span v-if="r.browserDriver || r.metrics?.browserDriver" class="round-driver">
                    {{ r.metrics?.browserDriver || r.browserDriver }}
                  </span>
                </button>
                <button
                  v-if="detail.compare"
                  type="button"
                  class="round-pill"
                  :class="{ active: subTab === 'compare' }"
                  @click="subTab = 'compare'"
                >
                  多轮对比
                </button>
              </div>
            </div>

            <!-- Executive Summary KPI Strip -->
            <div class="summary-strip">
              <span
                class="badge"
                :class="conclusionTone(detail.latestConclusion)"
                :title="detail.latestConclusionDetail || detail.latestConclusion"
              >
                当前结论：{{ detail.latestConclusion }}
              </span>

              <!-- Coverage breakdown -->
              <button
                v-if="detail.coverageCounts.total > 0"
                type="button"
                class="coverage-kpi-btn mono"
                title="点击查看完整覆盖矩阵"
                @click="goDetails()"
              >
                <span class="kpi-total">{{ detail.coverageCounts.total }} 项</span>
                <span class="kpi-sep">·</span>
                <span class="kpi-pass">{{ detail.coverageCounts.pass }} 通过</span>
                <template v-if="detail.coverageCounts.fail > 0">
                  <span class="kpi-sep">/</span>
                  <span class="kpi-fail">{{ detail.coverageCounts.fail }} 失败</span>
                </template>
                <template v-if="detail.coverageCounts.partial > 0">
                  <span class="kpi-sep">/</span>
                  <span class="kpi-partial">{{ detail.coverageCounts.partial }} 部分</span>
                </template>
                <template v-if="detail.coverageCounts.blocked > 0">
                  <span class="kpi-sep">/</span>
                  <span class="kpi-warn">{{ detail.coverageCounts.blocked }} 阻塞</span>
                </template>
                <span v-if="detail.coverageCounts.untested" class="kpi-warn">{{ detail.coverageCounts.untested }} 未执行</span>
                <span v-if="detail.coverageCounts.pending" class="kpi-warn">{{ detail.coverageCounts.pending }} 待确认</span>
                <span v-if="detail.coverageCounts.mixed" class="kpi-warn">{{ detail.coverageCounts.mixed }} 未细分</span>
                <template v-if="detail.coverageCounts.deviated > 0">
                  <span class="kpi-sep">/</span>
                  <span class="kpi-warn">{{ detail.coverageCounts.deviated }} 偏离</span>
                </template>
              </button>

              <span
                v-if="detail.structuredReport.defects.length > 0"
                class="badge fail"
              >
                缺陷 {{ detail.structuredReport.defects.length }}
              </span>

              <span
                v-if="detail.activeRound.metrics?.durationSec != null"
                class="summary-metric mono"
              >
                耗时 <strong>{{ detail.activeRound.metrics.durationSec }}s</strong>
              </span>

              <span v-if="detail.evidenceVerify" class="summary-metric">
                <span
                  class="badge"
                  :class="detail.evidenceVerify.ok ? 'pass' : 'fail'"
                >
                  证据 {{ detail.evidenceVerify.validLinks.length }}/{{ detail.evidenceVerify.totalLocalLinks }}
                  · {{ detail.evidenceVerify.sanitize.clean ? "0 泄露" : "发现敏感信息" }}
                </span>
              </span>

              <span class="summary-metric">
                <span
                  class="badge"
                  :class="detail.activeRound.status === 'cleaned' ? 'pass' : 'warn'"
                >
                  数据状态：{{ roundStatusLabel(detail.activeRound.status) }}
                </span>
              </span>

              <button
                v-if="detail.activeRound.amendments?.length"
                type="button"
                class="btn btn-sm btn-ghost"
                @click="showAmendments = !showAmendments"
              >
                {{ detail.activeRound.amendments.length }} 条更正记录
                {{ showAmendments ? "▲" : "▼" }}
              </button>
            </div>

            <!-- 5-State Proportional Micro-Bar -->
            <div
              v-if="detail.coverageCounts.total > 0"
              class="coverage-bar-track"
              :title="coverageBarTitle"
            >
              <div
                v-if="detail.coverageCounts.pass > 0"
                class="cb-seg pass"
                :style="{ width: pct(detail.coverageCounts.pass, detail.coverageCounts.total) }"
              ></div>
              <div
                v-if="detail.coverageCounts.partial > 0"
                class="cb-seg partial"
                :style="{ width: pct(detail.coverageCounts.partial, detail.coverageCounts.total) }"
              ></div>
              <div
                v-if="warningCount > 0"
                class="cb-seg warn"
                :style="{ width: pct(warningCount, detail.coverageCounts.total) }"
              ></div>
              <div
                v-if="detail.coverageCounts.fail > 0"
                class="cb-seg fail"
                :style="{ width: pct(detail.coverageCounts.fail, detail.coverageCounts.total) }"
              ></div>
            </div>

            <!-- Direct Verdict / Blocking Reason Callout -->
            <div
              v-if="
                detail.latestConclusionDetail &&
                detail.latestConclusionDetail !== detail.latestConclusion
              "
              class="conclusion-note"
              :class="conclusionTone(detail.latestConclusion)"
            >
              {{ detail.latestConclusionDetail }}
            </div>

            <!-- Expandable Amendments Box -->
            <div
              v-if="showAmendments && detail.activeRound.amendments?.length"
              class="amendment-box"
            >
              <div
                v-for="a in detail.activeRound.amendments"
                :key="a.id"
                class="amendment-row"
              >
                <span class="badge accent mono">{{ a.id }}</span>
                <strong>{{ a.conclusion }}</strong>
                <span>{{ a.note }}</span>
                <span v-if="a.resolvedItems.length" class="badge pass">
                  已解除: {{ a.resolvedItems.join("、") }}
                </span>
                <button
                  v-if="a.ref"
                  type="button"
                  class="btn btn-sm btn-ghost mono"
                  @click="openDrawer(a.ref)"
                >
                  查看 {{ a.ref }}
                </button>
              </div>
            </div>

            <!-- Sub-tabs aligned with dual-file architecture -->
            <div class="subtabs">
              <button
                type="button"
                class="subtab"
                :class="{ active: subTab === 'overview' }"
                @click="subTab = 'overview'"
              >
                决策总览
              </button>
              <button
                type="button"
                class="subtab"
                :class="{ active: subTab === 'details' }"
                @click="goDetails()"
              >
                执行明细 ({{ detail.coverageCounts.total }})
              </button>
              <button
                type="button"
                class="subtab"
                :class="{ active: subTab === 'evidence' }"
                @click="goEvidence('files')"
              >
                证据中心 ({{ detail.evidenceFiles.length }})
                <span
                  v-if="detail.visualComparisons.length > 0"
                  class="subtab-pill"
                >
                  含视觉对比
                </span>
              </button>
              <button
                type="button"
                class="subtab"
                :class="{ active: subTab === 'cleanup' }"
                @click="subTab = 'cleanup'"
              >
                数据清理与附件 ({{ detail.roundRecords.length }})
                <span
                  v-if="detail.roundUnregistered.length > 0 || detail.externalResources"
                  class="subtab-warn-dot"
                  title="存在清理例外或外部非 DB 资源"
                ></span>
              </button>
              <button
                v-if="detail.charterMarkdown"
                type="button"
                class="subtab"
                :class="{ active: subTab === 'charter' }"
                @click="subTab = 'charter'"
              >
                自测清单
              </button>
            </div>
          </div>
        </header>

        <!-- Sub-tab content -->
        <div ref="contentScrollEl" class="detail-content">
          <div class="detail-inner">
            <!-- Tab 1: Decision Overview -->
            <DecisionOverviewTab
              v-if="subTab === 'overview'"
              :detail="detail"
              @open-file="openDrawer"
              @go-details="goDetails"
              @go-visual="goEvidence('visual')"
              @go-cleanup="subTab = 'cleanup'"
              @notify="(m) => emit('notify', m)"
            />

            <!-- Tab 2: Execution Details & Coverage Matrix -->
            <ExecutionDetailsTab
              v-else-if="subTab === 'details'"
              :detail="detail"
              :initial-layer="detailsInitialLayer"
              @open-file="openDrawer"
              @go-visual="goEvidence('visual')"
              @go-cleanup="subTab = 'cleanup'"
            />

            <!-- Tab 3: Evidence Center (Files + Dual-Viewport Visual Comparison) -->
            <EvidenceCenterTab
              v-else-if="subTab === 'evidence'"
              :detail="detail"
              :initial-view="evidenceInitialView"
              @open-file="openDrawer"
              @open-lightbox="openLightbox"
              @open-dual-lightbox="openDualLightbox"
              @reload="reloadCurrentRun"
            />

            <!-- Tab 4: Data Cleanup, External Resources & Attachments -->
            <DataCleanupTab
              v-else-if="subTab === 'cleanup'"
              :detail="detail"
              :marking-cleaned="markingCleaned"
              @open-file="openDrawer"
              @copy-sql="copyCleanupSql"
              @mark-cleaned="handleMarkCleaned"
            />

            <!-- Tab 5: Charter -->
            <div v-else-if="subTab === 'charter'" class="panel section-card">
              <div class="section-head">
                <h2>需求自测清单（charter.md）</h2>
              </div>
              <div class="md-body" v-html="renderedCharter"></div>
            </div>

            <!-- Tab 6: Multi-round Comparison -->
            <div v-else-if="subTab === 'compare' && detail.compare" class="stack-gap">
              <div class="panel section-card">
                <div class="section-head">
                  <h2>多轮执行与浏览器驱动横向对比</h2>
                </div>
                <div class="table-wrap">
                  <table class="data-table">
                    <thead>
                      <tr>
                        <th>轮次</th>
                        <th>浏览器驱动</th>
                        <th>执行耗时</th>
                        <th>准备耗时</th>
                        <th>UI 步骤通过率</th>
                        <th>重试</th>
                        <th>登录失败</th>
                        <th>登记记录</th>
                        <th>备注</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="row in detail.compare.rows" :key="row.round">
                        <td class="mono"><strong>{{ row.round }}</strong></td>
                        <td class="mono"><span class="badge accent">{{ row.driver }}</span></td>
                        <td class="mono">{{ row.durationSec != null ? `${row.durationSec}s` : "-" }}</td>
                        <td class="mono">{{ row.prepDurationSec != null ? `${row.prepDurationSec}s` : "-" }}</td>
                        <td class="mono">{{ row.stepSuccessRate }}</td>
                        <td class="mono">{{ row.uiStepsRetries ?? "-" }}</td>
                        <td class="mono">{{ row.authFailures ?? "-" }}</td>
                        <td class="mono">{{ row.recordsCount }}</td>
                        <td class="notes-cell">{{ row.notes || "-" }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              <!-- Phase breakdown bars -->
              <div v-if="roundsWithPhaseBreakdown.length > 0" class="panel section-card">
                <div class="section-head">
                  <h2>分阶段耗时构成（自动采集日志）</h2>
                </div>
                <div class="phase-bars">
                  <div
                    v-for="rd in roundsWithPhaseBreakdown"
                    :key="rd.round"
                    class="phase-bar-row"
                  >
                    <div class="phase-bar-label mono">
                      {{ rd.round }} ({{ rd.metrics?.browserDriver || rd.browserDriver }})
                    </div>
                    <div class="phase-track">
                      <div
                        v-for="seg in phaseSegments(rd)"
                        :key="seg.key"
                        class="phase-seg"
                        :class="seg.key"
                        :style="{ width: `${seg.pct}%` }"
                        :title="`${seg.label}: ${seg.sec}s (${seg.steps}步)`"
                      >
                        <span v-if="seg.pct >= 12">{{ seg.label }} {{ seg.sec }}s</span>
                      </div>
                    </div>
                  </div>
                </div>
                <div class="phase-legend">
                  <span><i class="dot prep"></i>准备 prep</span>
                  <span><i class="dot exec"></i>执行 exec</span>
                  <span><i class="dot evidence"></i>取证 evidence</span>
                  <span><i class="dot recover"></i>恢复 recover</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </template>
    </section>

    <!-- Launch Test Modal -->
    <LaunchTestModal
      :open="launchModalOpen"
      :runs="runs"
      @close="launchModalOpen = false"
      @launched="onSessionLaunched"
      @go-config="launchModalOpen = false; emit('go-config')"
      @notify="(m) => emit('notify', m)"
    />

    <!-- Slide-over Evidence Drawer -->
    <EvidenceDrawer
      :open="drawerOpen"
      :run-id="detail?.runFile.runId || ''"
      :rel-path="drawerRelPath"
      :all-json-files="allJsonFiles"
      @close="drawerOpen = false"
      @lightbox="openLightbox"
    />

    <!-- Single-Image Fullscreen Lightbox -->
    <div
      v-if="lightboxPath && detail"
      class="lightbox-backdrop"
      @click.self="lightboxPath = ''"
    >
      <div class="lightbox-topbar">
        <span class="mono">{{ lightboxPath }} ({{ lightboxIndex + 1 }}/{{ allImages.length }})</span>
        <div class="lightbox-controls">
          <button type="button" class="btn btn-sm" @click="stepLightbox(-1)">上一张 ←</button>
          <button type="button" class="btn btn-sm" @click="stepLightbox(1)">下一张 →</button>
          <button type="button" class="btn btn-sm" @click="lightboxPath = ''">关闭 Esc</button>
        </div>
      </div>
      <img
        :src="api.runFileUrl(detail.runFile.runId, lightboxPath)"
        :alt="lightboxPath"
        class="lightbox-img"
      />
    </div>

    <!-- Dual-Viewport Side-by-Side Fullscreen Lightbox -->
    <div
      v-if="dualLightboxPair && detail"
      class="lightbox-backdrop"
      @click.self="dualLightboxPair = null"
    >
      <div class="lightbox-topbar">
        <span>
          <strong>{{ dualLightboxPair.state }}</strong>
          · <span class="mono">{{ dualLightboxPair.leftViewport }} vs {{ dualLightboxPair.rightViewport }}</span>
        </span>
        <button type="button" class="btn btn-sm" @click="dualLightboxPair = null">
          关闭 Esc
        </button>
      </div>
      <div class="dual-lightbox-grid">
        <div class="dual-lightbox-col">
          <div class="dual-lightbox-label mono">{{ dualLightboxPair.leftViewport }} · {{ dualLightboxPair.leftLabel }}</div>
          <img
            :src="api.runFileUrl(detail.runFile.runId, dualLightboxPair.leftPath)"
            :alt="dualLightboxPair.leftLabel"
            class="dual-lightbox-img"
          />
        </div>
        <div class="dual-lightbox-col">
          <div class="dual-lightbox-label mono">{{ dualLightboxPair.rightViewport }} · {{ dualLightboxPair.rightLabel }}</div>
          <img
            :src="api.runFileUrl(detail.runFile.runId, dualLightboxPair.rightPath)"
            :alt="dualLightboxPair.rightLabel"
            class="dual-lightbox-img"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { marked } from "marked";
import { computed, onMounted, onUnmounted, ref } from "vue";
import {
  api,
  type EvidenceFileItem,
  type LiveCodexSession,
  type RunDetailResponse,
  type RunListItem,
  type RunRound,
  type VisualComparisonItem,
} from "../api";
import DataCleanupTab from "../components/DataCleanupTab.vue";
import DecisionOverviewTab from "../components/DecisionOverviewTab.vue";
import EvidenceCenterTab from "../components/EvidenceCenterTab.vue";
import EvidenceDrawer from "../components/EvidenceDrawer.vue";
import ExecutionDetailsTab from "../components/ExecutionDetailsTab.vue";
import LaunchTestModal from "../components/LaunchTestModal.vue";
import LiveRunConsole from "../components/LiveRunConsole.vue";

const emit = defineEmits<{
  "go-config": [];
  notify: [msg: string];
}>();

const runs = ref<RunListItem[]>([]);
const codexSessions = ref<LiveCodexSession[]>([]);
const activeSessionId = ref("");
const launchModalOpen = ref(false);
const loadingRuns = ref(true);
const searchQuery = ref("");
const selectedRunId = ref("");
const activeRoundName = ref("");
const detail = ref<RunDetailResponse | null>(null);
const loadingDetail = ref(false);
const subTab = ref<
  "overview" | "details" | "evidence" | "cleanup" | "charter" | "compare"
>("overview");
const detailsInitialLayer = ref<string>("");
const evidenceInitialView = ref<"files" | "visual">("files");
const contentScrollEl = ref<HTMLElement | null>(null);

const showAmendments = ref(false);
const markingCleaned = ref(false);

const drawerOpen = ref(false);
const drawerRelPath = ref("");
const lightboxPath = ref("");
const dualLightboxPair = ref<VisualComparisonItem | null>(null);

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

const warningCount = computed(() => {
  const c = detail.value?.coverageCounts;
  return c ? c.blocked + c.untested + c.pending + c.mixed + c.deviated : 0;
});

const coverageBarTitle = computed(() => {
  const c = detail.value?.coverageCounts;
  if (!c) return "";
  return `共 ${c.total} 项：通过 ${c.pass} / 部分覆盖 ${c.partial} / 阻塞 ${c.blocked} / 未执行 ${c.untested} / 待确认 ${c.pending} / 未细分 ${c.mixed} / 偏离 ${c.deviated} / 失败 ${c.fail}`;
});

const roundsWithPhaseBreakdown = computed(() =>
  (detail.value?.runFile.rounds ?? []).filter((r) => r.metrics?.phaseBreakdown),
);

function pct(part: number, total: number): string {
  if (total <= 0) return "0%";
  return `${Math.max(2, (part / total) * 100)}%`;
}

function phaseSegments(rd: RunRound) {
  const pb = rd.metrics?.phaseBreakdown;
  if (!pb) return [];
  const raw = [
    { key: "prep", label: "准备", sec: pb.prep?.durationSec ?? 0, steps: pb.prep?.steps ?? 0 },
    { key: "exec", label: "执行", sec: pb.exec?.durationSec ?? 0, steps: pb.exec?.steps ?? 0 },
    { key: "evidence", label: "取证", sec: pb.evidence?.durationSec ?? 0, steps: pb.evidence?.steps ?? 0 },
    { key: "recover", label: "恢复", sec: pb.recover?.durationSec ?? 0, steps: pb.recover?.steps ?? 0 },
  ].filter((x) => x.sec > 0);
  const total = raw.reduce((s, x) => s + x.sec, 0) || 1;
  return raw.map((x) => ({ ...x, pct: Math.max(4, (x.sec / total) * 100) }));
}

const lightboxIndex = computed(() =>
  allImages.value.findIndex((i) => i.relPath === lightboxPath.value),
);

function conclusionTone(c: string): string {
  if (c.includes("不建议") || c.includes("缺陷") || c.includes("失败")) return "fail";
  if (c.includes("风险") || c.includes("阻塞") || c.includes("缺口")) return "warn";
  if (c.includes("可提测")) return "pass";
  if (c.includes("执行中") || c.includes("待确认")) return "accent";
  return "";
}

function roundStatusLabel(s: string): string {
  if (s === "cleaned") return "已清理";
  if (s === "closed") return "待清理";
  return "进行中";
}

function formatTime(iso: string): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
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
  if (clean.startsWith("report-") || clean.startsWith("details-") || clean.startsWith("cleanup-") || clean === "charter.md" || clean === "run.json") {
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
    waiting_gate1: "待闸门1确认",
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
  return "accent";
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
  const idx = codexSessions.value.findIndex(
    (s) => s.sessionId === updated.sessionId,
  );
  const prevReportExists = idx >= 0 ? codexSessions.value[idx]!.disk.reportExists : false;
  if (idx >= 0) {
    codexSessions.value[idx] = updated;
  } else {
    codexSessions.value.unshift(updated);
  }
  if (updated.disk.reportExists && !prevReportExists) {
    void loadRuns(true);
  }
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
    if (
      runs.value.length > 0 &&
      !selectedRunId.value &&
      !activeSessionId.value
    ) {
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
    if (subTab.value === "compare" && !res.compare) {
      subTab.value = "overview";
    }
    contentScrollEl.value?.scrollTo({ top: 0 });
  } finally {
    loadingDetail.value = false;
  }
}

async function switchRound(round: string) {
  if (subTab.value === "compare") {
    subTab.value = "overview";
  }
  if (selectedRunId.value) {
    await selectRun(selectedRunId.value, round);
  }
}

async function reloadCurrentRun() {
  if (selectedRunId.value) {
    await selectRun(selectedRunId.value, activeRoundName.value);
    emit("notify", "已重新核查本轮证据完整性");
  }
}

async function copyCleanupSql() {
  if (!detail.value?.cleanupSql) return;
  await navigator.clipboard.writeText(detail.value.cleanupSql);
  emit("notify", "清理 SQL 已复制，请核对行数后在测试库手工执行");
}

async function copyStarterPrompt() {
  await navigator.clipboard.writeText(starterPrompt);
  emit("notify", "启动话术已复制");
}

async function handleMarkCleaned() {
  if (!detail.value) return;
  const round = detail.value.activeRound.round;
  if (!window.confirm(`确认已在测试库手工执行完 ${detail.value.cleanupFileName}，并将 ${round} 标记为已清理？`)) {
    return;
  }
  markingCleaned.value = true;
  try {
    await api.markCleaned(detail.value.runFile.runId, round);
    await selectRun(detail.value.runFile.runId, round);
    emit("notify", `${round} 已标记为已清理`);
  } finally {
    markingCleaned.value = false;
  }
}

function onKeydown(e: KeyboardEvent) {
  if (dualLightboxPair.value) {
    if (e.key === "Escape") dualLightboxPair.value = null;
    return;
  }
  if (lightboxPath.value) {
    if (e.key === "Escape") lightboxPath.value = "";
    else if (e.key === "ArrowLeft") stepLightbox(-1);
    else if (e.key === "ArrowRight") stepLightbox(1);
    return;
  }
  if (drawerOpen.value && e.key === "Escape") {
    drawerOpen.value = false;
  }
}

onMounted(() => {
  void loadSessions();
  void loadRuns();
  window.addEventListener("keydown", onKeydown);
});

onUnmounted(() => {
  window.removeEventListener("keydown", onKeydown);
});
</script>

<style scoped>
.reports-layout {
  display: flex;
  height: 100%;
  overflow: hidden;
}

.runs-sidebar {
  width: 280px;
  flex: 0 0 280px;
  background: var(--bg-surface);
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.sidebar-top {
  padding: 12px;
  border-bottom: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.launch-cta-btn {
  width: 100%;
  height: 34px;
  font-weight: 600;
}

.sidebar-group-label {
  padding: 6px 4px 2px;
  font-size: 11px;
  font-weight: 600;
  color: var(--ink-muted);
  letter-spacing: 0.02em;
}

.session-item {
  border-left: 3px solid var(--accent);
}

.mini-pulse {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  animation: st-mini-pulse 1.2s ease-in-out infinite;
}

@keyframes st-mini-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}

.sidebar-empty {
  padding: 24px 16px;
  color: var(--ink-muted);
  font-size: 13px;
  text-align: center;
}

.runs-list {
  flex: 1;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.run-item {
  width: 100%;
  min-width: 0;
  overflow: hidden;
  text-align: left;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--bg-surface);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}

.run-item:hover {
  background: var(--bg-canvas);
  border-color: var(--border-strong);
}

.run-item.active {
  background: var(--accent-soft);
  border-color: #93c5fd;
}

.run-item-title {
  font-weight: 600;
  font-size: 13px;
  color: var(--ink-primary);
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.run-item-status-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.run-item-badge {
  font-size: 11.5px;
  padding: 1px 7px;
  max-width: 148px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.run-item-rounds {
  font-size: 11.5px;
  color: var(--ink-secondary);
  white-space: nowrap;
  flex-shrink: 0;
}

.run-item-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--ink-muted);
}

.run-item-time {
  font-size: 11.5px;
  color: var(--ink-muted);
  white-space: nowrap;
}

.reports-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.main-loading {
  padding: 48px;
  text-align: center;
  color: var(--ink-secondary);
}

.empty-hero {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}

.empty-card {
  max-width: 600px;
  width: 100%;
  padding: 24px;
}

.empty-card h2 {
  margin: 0 0 8px;
  font-size: 17px;
}

.empty-desc {
  margin: 0 0 14px;
  color: var(--ink-secondary);
}

.empty-actions {
  display: flex;
  gap: 10px;
  margin-top: 14px;
}

.detail-header {
  flex: 0 0 auto;
  background: var(--bg-surface);
  border-bottom: 1px solid var(--border);
  padding: 14px 24px 0;
}

.detail-inner {
  max-width: 1200px;
  width: 100%;
  margin: 0 auto;
}

.detail-title-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.detail-title-block {
  min-width: 0;
}

.detail-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
}

.detail-subtitle {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  margin-top: 4px;
  font-size: 12px;
  color: var(--ink-secondary);
}

.round-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.round-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-strong);
  background: var(--bg-surface);
  font-size: 12.5px;
  cursor: pointer;
  color: var(--ink-primary);
}

.round-pill:hover {
  background: var(--bg-subtle);
}

.round-pill.active {
  background: var(--accent);
  border-color: var(--accent);
  color: #ffffff;
}

.round-driver {
  font-size: 11.5px;
  opacity: 0.85;
}

.summary-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
  margin-top: 10px;
  padding: 9px 12px;
  background: var(--bg-canvas);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
}

.coverage-kpi-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  font-size: 12px;
  cursor: pointer;
}

.coverage-kpi-btn:hover {
  border-color: var(--accent);
}

.kpi-total { font-weight: 600; color: var(--ink-primary); }
.kpi-sep { color: var(--border-strong); }
.kpi-pass { color: var(--pass); font-weight: 500; }
.kpi-fail { color: var(--fail); font-weight: 600; }
.kpi-partial { color: var(--accent); font-weight: 500; }
.kpi-warn { color: var(--warn); font-weight: 500; }

.coverage-bar-track {
  display: flex;
  height: 4px;
  margin-top: 6px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--bg-subtle);
}

.cb-seg.pass { background: var(--pass); }
.cb-seg.partial { background: #3b82f6; }
.cb-seg.warn { background: #f59e0b; }
.cb-seg.fail { background: var(--fail); }

.summary-metric {
  font-size: 12.5px;
  color: var(--ink-secondary);
}

.conclusion-note {
  margin-top: 8px;
  padding: 7px 12px;
  border-radius: var(--radius-md);
  font-size: 12.5px;
  line-height: 1.5;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--ink-secondary);
}

.conclusion-note.fail {
  background: var(--fail-bg);
  border-color: var(--fail-border);
  color: var(--fail);
}

.conclusion-note.warn {
  background: var(--warn-bg);
  border-color: var(--warn-border);
  color: var(--warn);
}

.conclusion-note.pass {
  background: var(--pass-bg);
  border-color: var(--pass-border);
  color: var(--pass);
}

.amendment-box {
  margin-top: 8px;
  padding: 10px 12px;
  background: var(--accent-soft);
  border: 1px solid #bfdbfe;
  border-radius: var(--radius-md);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.amendment-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
}

.subtabs {
  display: flex;
  gap: 4px;
  margin-top: 10px;
  overflow-x: auto;
}

.subtab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border: none;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--ink-secondary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.subtab:hover {
  color: var(--ink-primary);
}

.subtab.active {
  color: var(--accent);
  border-bottom-color: var(--accent);
}

.subtab-pill {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  background: var(--accent-soft);
  color: var(--accent);
}

.subtab-warn-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--warn);
}

.detail-content {
  flex: 1;
  overflow-y: auto;
  padding: 18px 24px 36px;
}

.stack-gap {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.section-card {
  padding: 16px 18px;
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.section-head h2 {
  margin: 0;
  font-size: 14.5px;
  font-weight: 600;
}

.notes-cell {
  max-width: 260px;
  font-size: 12px;
  color: var(--ink-secondary);
}

.phase-bars {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.phase-bar-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

.phase-bar-label {
  width: 160px;
  flex-shrink: 0;
  font-size: 12.5px;
}

.phase-track {
  flex: 1;
  height: 24px;
  display: flex;
  border-radius: var(--radius-sm);
  overflow: hidden;
  background: var(--bg-subtle);
}

.phase-seg {
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  color: #ffffff;
  white-space: nowrap;
  overflow: hidden;
  padding: 0 4px;
}

.phase-seg.prep { background: #64748b; }
.phase-seg.exec { background: #1d4ed8; }
.phase-seg.evidence { background: #15803d; }
.phase-seg.recover { background: #d97706; }

.phase-legend {
  display: flex;
  gap: 16px;
  margin-top: 12px;
  font-size: 12px;
  color: var(--ink-secondary);
}

.phase-legend .dot {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 2px;
  margin-right: 5px;
}

.phase-legend .dot.prep { background: #64748b; }
.phase-legend .dot.exec { background: #1d4ed8; }
.phase-legend .dot.evidence { background: #15803d; }
.phase-legend .dot.recover { background: #d97706; }

.lightbox-backdrop {
  position: fixed;
  inset: 0;
  z-index: 150;
  background: rgba(15, 23, 42, 0.9);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.lightbox-topbar {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  height: 48px;
  padding: 0 20px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: #f8fafc;
  background: rgba(15, 23, 42, 0.78);
  font-size: 12.5px;
}

.lightbox-controls {
  display: flex;
  gap: 8px;
}

.lightbox-img {
  max-width: 92vw;
  max-height: 82vh;
  margin-top: 32px;
  border-radius: var(--radius-md);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.4);
}

.dual-lightbox-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  width: 96vw;
  max-height: 84vh;
  margin-top: 36px;
}

.dual-lightbox-col {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.dual-lightbox-label {
  color: #e2e8f0;
  font-size: 12px;
}

.dual-lightbox-img {
  max-width: 100%;
  max-height: 76vh;
  border-radius: var(--radius-md);
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: #0f172a;
}
</style>
