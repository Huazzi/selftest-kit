<template>
  <div class="stack-gap">
    <section v-if="detail.coverageSource === 'case-results-json' && detail.coreFollowUps.length" class="panel section-card">
      <div class="section-head"><h2>核心验证跟进</h2></div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr><th>位置</th><th>未验证行为</th><th>原因</th><th>下一步</th></tr>
          </thead>
          <tbody>
            <tr v-for="item in detail.coreFollowUps" :key="item.location">
              <td class="mono">{{ item.location }}</td>
              <td>{{ item.behavior }}</td>
              <td>{{ item.reason || "—" }}</td>
              <td>
                <button
                  v-if="item.defectId"
                  type="button"
                  class="btn btn-sm btn-ghost"
                  @click="emit('go-defect', item.defectId)"
                >{{ item.next }}</button>
                <template v-else>{{ item.next || "—" }}</template>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- Coverage Matrix Interactive Workbench -->
    <section class="panel section-card">
      <div class="section-head">
        <div class="head-title-group">
          <h2>完整覆盖矩阵</h2>
          <span v-if="sourceLabel" class="badge mono">{{ sourceLabel }}</span>
        </div>
        <div class="head-actions">
          <input
            v-model="searchQuery"
            class="input matrix-search"
            type="search"
            placeholder="搜索用例、原因或负责人"
          />
          <button
            v-if="detail.detailsFileName"
            type="button"
            class="btn btn-sm"
            @click="emit('open-file', detail.detailsFileName)"
          >
            打开 {{ detail.detailsFileName }}
          </button>
        </div>
      </div>

      <div class="field-hint">
        <span>分支 <code class="mono">{{ detail.runFile.branch }}</code></span>
        <span v-if="detail.activeRound.metrics?.durationSec != null"> · 耗时 {{ detail.activeRound.metrics.durationSec }}s</span>
        <p v-if="detail.reqCoverageText">{{ detail.reqCoverageText }}</p>
      </div>
      <div v-if="detail.coverageRows.length === 0" class="field-hint">
        本轮未解析到覆盖矩阵记录。
      </div>

      <template v-else>
        <div class="field-hint">
          六态结果：通过（符合预期）、失败（不符合 PRD 或已确认预期 EXP）、部分覆盖（仅完成部分目标断言）、阻塞（前置条件不满足）、未执行（尚未执行或本轮暂缓）、待确认（缺少明确判定依据）。
          <span v-if="detail.coverageCounts.mixed">旧报告中的“阻塞／未覆盖”未细分，请查看逐项说明。</span>
        </div>
        <div class="filter-bar">
          <div class="filter-chips">
            <button
              v-for="f in statusFilters"
              :key="f.key"
              type="button"
              class="chip"
              :class="{ active: statusFilter === f.key }"
              @click="statusFilter = f.key"
            >
              {{ f.label }} ({{ f.count }})
            </button>
          </div>

          <div v-if="layerFilters.length > 2" class="layer-chips">
            <button
              v-for="lf in layerFilters"
              :key="lf.key"
              type="button"
              class="layer-chip mono"
              :class="{ active: layerFilter === lf.key }"
              @click="layerFilter = lf.key"
            >
              {{ lf.label }}
            </button>
          </div>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width: 118px">用例</th>
                <th style="width: 108px">结果</th>
                <th v-if="hasExpectationSource" style="width: 150px">预期来源</th>
                <th v-if="hasSummary">实测范围、缺口与处理建议</th>
                <th :style="hasSummary ? 'width: 280px' : undefined">关联证据</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="filteredRows.length === 0">
                <td :colspan="colSpan" class="empty-cell">
                  无匹配的用例项，请放宽筛选条件
                </td>
              </tr>
              <tr v-for="row in filteredRows" :key="row.caseId">
                <td class="mono">
                  <strong>{{ row.caseId }}</strong>
                </td>
                <td>
                  <span class="badge" :class="statusTone(row.normalizedStatus)">
                    {{ row.result }}
                  </span>
                </td>
                <td v-if="hasExpectationSource" class="source-cell mono">
                  <span v-if="row.expectationSource" class="source-pill">
                    {{ row.expectationSource }}
                  </span>
                  <span v-else class="muted-dash">—</span>
                </td>
                <td v-if="hasSummary" class="summary-cell">
                  {{ row.summary }}
                  <div v-for="(item, idx) in row.followUps" :key="idx" class="follow-up">
                    <strong>{{ item.reason }} · {{ item.owner }}</strong>
                    <div>{{ item.next }}</div>
                    <div v-if="item.done">验收标准 · {{ item.done }}</div>
                  </div>
                </td>
                <td>
                  <div class="ev-link-list">
                    <button
                      v-for="(link, idx) in row.evidenceLinks"
                      :key="idx"
                      type="button"
                      class="ev-link-btn mono"
                      :title="link.target"
                      @click="emit('open-file', link.target)"
                    >
                      {{ link.label }}
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </section>

    <!-- Remaining Details Sections from details-R<n>.md (excluding duplicated Matrix section) -->
    <template v-for="sec in nonMatrixSections" :key="sec.id">
      <section
        class="panel section-card"
        :class="{ 'process-card': sec.kind === 'process' }"
      >
        <div class="section-head">
          <div class="head-title-group">
            <h2>{{ sec.heading }}</h2>
            <span v-if="sec.kind === 'process'" class="badge">
              执行过程记录（非产品缺陷）
            </span>
          </div>
          <div class="head-actions">
            <button
              v-if="sec.kind === 'visual' && detail.visualComparisons.length > 0"
              type="button"
              class="btn btn-sm btn-primary"
              @click="emit('go-visual')"
            >
              进入双视口并排对比 ({{ detail.visualComparisons.length }} 组) →
            </button>
            <button
              v-if="sec.kind === 'process'"
              type="button"
              class="btn btn-sm btn-ghost"
              @click="toggleProcess(sec.id)"
            >
              {{ expandedProcess[sec.id] ? "收起 ▲" : "展开查看 ▼" }}
            </button>
          </div>
        </div>

        <div
          v-if="sec.kind !== 'process' || expandedProcess[sec.id]"
          class="md-body"
          v-html="renderMd(sec.markdown)"
          @click="onMarkdownClick"
        ></div>
        <div v-else class="field-hint">
          包含测试 Agent 踩坑、重试插曲、指标口径与工具包改进建议，默认折叠以免干扰缺陷排查。
        </div>
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
import { marked } from "marked";
import { computed, ref, watch } from "vue";
import type {
  CaseLayer,
  NormalizedCaseStatus,
  RunDetailResponse,
} from "../api";

const props = defineProps<{
  detail: RunDetailResponse;
  initialLayer?: string;
}>();

const emit = defineEmits<{
  "open-file": [relPath: string];
  "go-defect": [id: string];
  "go-visual": [];
  "go-cleanup": [];
}>();

const statusFilter = ref<"all" | NormalizedCaseStatus>("all");
const layerFilter = ref<"all" | CaseLayer>("all");
const searchQuery = ref("");
const expandedProcess = ref<Record<string, boolean>>({});

watch(
  () => props.initialLayer,
  (val) => {
    if (
      val &&
      (["unit", "smoke", "api", "ui", "vis", "other"] as const).includes(
        val as CaseLayer,
      )
    ) {
      layerFilter.value = val as CaseLayer;
    } else if (val === "") {
      layerFilter.value = "all";
    }
  },
  { immediate: true },
);

watch(
  () => [props.detail.runFile.runId, props.detail.activeRound.round],
  () => {
    statusFilter.value = "all";
    searchQuery.value = "";
    expandedProcess.value = {};
  },
);

const sourceLabel = computed(() => {
  const s = props.detail.coverageSource;
  if (s === "case-results-json") return `来源: case-results-${props.detail.activeRound.round}.json`;
  if (s === "details-md") return `来源: ${props.detail.detailsFileName}`;
  if (s === "report-md") return `来源: ${props.detail.reportFileName}`;
  return "";
});

const hasSummary = computed(() =>
  props.detail.coverageRows.some((r) => r.summary.trim().length > 0 || Boolean(r.followUps?.length)),
);

const hasExpectationSource = computed(() =>
  props.detail.coverageRows.some((r) => Boolean(r.expectationSource?.trim())),
);

const colSpan = computed(
  () => 3 + (hasExpectationSource.value ? 1 : 0) + (hasSummary.value ? 1 : 0),
);

const statusFilters = computed(() => {
  const c = props.detail.coverageCounts;
  const list: Array<{ key: "all" | NormalizedCaseStatus; label: string; count: number }> = [
    { key: "all", label: "全部", count: c.total },
    { key: "fail", label: "失败", count: c.fail },
  ];
  if (c.partial > 0) list.push({ key: "partial", label: "部分覆盖", count: c.partial });
  if (c.blocked > 0) list.push({ key: "blocked", label: "阻塞", count: c.blocked });
  if (c.untested > 0) list.push({ key: "untested", label: "未执行", count: c.untested });
  if (c.pending > 0) list.push({ key: "pending", label: "待确认", count: c.pending });
  if (c.mixed > 0) list.push({ key: "mixed", label: "旧版未细分", count: c.mixed });
  list.push({ key: "pass", label: "通过", count: c.pass });
  return list;
});

const layerFilters = computed(() => {
  const rows = props.detail.coverageRows;
  const counts = new Map<CaseLayer, number>();
  for (const r of rows) {
    counts.set(r.layer, (counts.get(r.layer) ?? 0) + 1);
  }
  const order: Array<{ key: CaseLayer; label: string }> = [
    { key: "unit", label: "UNIT" },
    { key: "smoke", label: "SMOKE" },
    { key: "api", label: "API" },
    { key: "ui", label: "UI" },
    { key: "vis", label: "VIS" },
    { key: "other", label: "其他" },
  ];
  const out: Array<{ key: "all" | CaseLayer; label: string }> = [
    { key: "all", label: "全部层级" },
  ];
  for (const item of order) {
    const n = counts.get(item.key);
    if (n) out.push({ key: item.key, label: `${item.label} (${n})` });
  }
  return out;
});

const filteredRows = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return props.detail.coverageRows.filter((r) => {
    if (statusFilter.value !== "all" && r.normalizedStatus !== statusFilter.value) {
      return false;
    }
    if (layerFilter.value !== "all" && r.layer !== layerFilter.value) {
      return false;
    }
    if (
      q &&
      !r.caseId.toLowerCase().includes(q) &&
      !r.summary.toLowerCase().includes(q) &&
      !r.result.toLowerCase().includes(q) &&
      !(r.expectationSource ?? "").toLowerCase().includes(q) &&
      !r.followUps?.some(item => Object.values(item).join(" ").toLowerCase().includes(q))
    ) {
      return false;
    }
    return true;
  });
});

const nonMatrixSections = computed(() =>
  props.detail.detailsSections.filter((s) => s.kind !== "matrix"),
);

function statusTone(s: NormalizedCaseStatus): string {
  if (s === "pass") return "pass";
  if (s === "fail") return "fail";
  if (s === "partial") return "warn";
  if (s === "blocked" || s === "mixed") return "warn";
  if (s === "pending") return "accent";
  return "";
}

function toggleProcess(id: string) {
  expandedProcess.value[id] = !expandedProcess.value[id];
}

function renderMd(md: string): string {
  return marked.parse(md, { async: false }) as string;
}

function onMarkdownClick(e: MouseEvent) {
  const target = (e.target as HTMLElement | null)?.closest("a");
  if (!target) return;
  const href = target.getAttribute("href");
  if (!href || /^(?:https?:|mailto:|#)/i.test(href)) return;
  e.preventDefault();
  const clean = decodeURIComponent(href.split("#")[0]!.split("?")[0]!);
  if (clean === props.detail.cleanupFileName) {
    emit("go-cleanup");
    return;
  }
  emit("open-file", clean);
}
</script>

<style scoped>
.stack-gap {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.section-card {
  padding: 16px 18px;
}

.process-card {
  background: var(--bg-canvas);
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

.head-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.follow-up {
  border-left: 3px solid var(--border-strong);
  padding-left: 10px;
  margin-top: 8px;
  line-height: 1.65;
}

.matrix-search {
  width: 210px;
}

.filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.filter-chips,
.layer-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.chip {
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: var(--bg-surface);
  font-size: 12px;
  color: var(--ink-secondary);
  cursor: pointer;
}

.chip.active {
  background: var(--ink-primary);
  border-color: var(--ink-primary);
  color: #ffffff;
}

.layer-chip {
  padding: 3px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  font-size: 11.5px;
  color: var(--ink-secondary);
  cursor: pointer;
}

.layer-chip.active {
  background: var(--accent-soft);
  border-color: #93c5fd;
  color: var(--accent);
  font-weight: 600;
}

.summary-cell {
  font-size: 13px;
  line-height: 1.5;
  color: var(--ink-primary);
}

.source-cell {
  font-size: 12px;
  color: var(--ink-secondary);
}

.source-pill {
  display: inline-block;
  padding: 2px 7px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--ink-secondary);
  line-height: 1.4;
}

.muted-dash {
  color: var(--ink-muted);
}

.empty-cell {
  text-align: center;
  color: var(--ink-muted);
  padding: 24px 12px !important;
}

.ev-link-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.ev-link-btn {
  display: inline-block;
  max-width: 230px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 2px 7px;
  font-size: 11.5px;
  border-radius: var(--radius-sm);
  border: 1px solid #bfdbfe;
  background: var(--accent-soft);
  color: var(--accent);
  cursor: pointer;
}

.ev-link-btn:hover {
  background: #dbeafe;
}
</style>
