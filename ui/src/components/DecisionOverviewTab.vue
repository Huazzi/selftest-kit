<template>
  <div class="overview-stack">
    <!-- Compact Mode Switcher -->
    <div class="overview-top">
      <div class="overview-meta mono">
        <span>{{ detail.reportFileName }}</span>
        <span v-if="detail.detailsFileName" class="sep">·</span>
        <button
          v-if="detail.detailsFileName"
          type="button"
          class="inline-link"
          @click="emit('go-details')"
        >
          查看执行明细
        </button>
      </div>

      <div
        v-if="sr.hasStructuredFormat"
        class="segmented"
        role="group"
        aria-label="阅读模式"
      >
        <button
          type="button"
          class="segmented-item"
          :aria-pressed="viewMode === 'structured'"
          @click="viewMode = 'structured'"
        >
          决策视图
        </button>
        <button
          type="button"
          class="segmented-item"
          :aria-pressed="viewMode === 'markdown'"
          @click="viewMode = 'markdown'"
        >
          Markdown 原文
        </button>
      </div>
    </div>

    <!-- Structured Decision View -->
    <template v-if="sr.hasStructuredFormat && viewMode === 'structured'">
      <!-- Cross-round table (R2+) -->
      <section v-if="sr.crossRoundTable" class="ov-sec">
        <h2 class="sec-h2">跨轮次变化</h2>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th v-for="(h, i) in sr.crossRoundTable.headers" :key="i">{{ h }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, rIdx) in sr.crossRoundTable.rows" :key="rIdx">
                <td v-for="(cell, cIdx) in row" :key="cIdx">
                  <span v-html="renderInlineMd(cell)" @click="onMarkdownClick"></span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- Defects -->
      <section class="ov-sec">
        <div class="sec-head">
          <h2 class="sec-h2">发现的问题</h2>
          <div
            v-if="defects.length > 1"
            class="segmented"
            role="group"
            aria-label="按严重度筛选"
          >
            <button
              type="button"
              class="segmented-item"
              :aria-pressed="sevFilter === 'all'"
              @click="sevFilter = 'all'"
            >
              全部 {{ defects.length }}
            </button>
            <button
              v-if="p1Count > 0"
              type="button"
              class="segmented-item"
              :aria-pressed="sevFilter === 'P1'"
              @click="sevFilter = 'P1'"
            >
              P1 · {{ p1Count }}
            </button>
            <button
              v-if="p2Count > 0"
              type="button"
              class="segmented-item"
              :aria-pressed="sevFilter === 'P2'"
              @click="sevFilter = 'P2'"
            >
              P2 · {{ p2Count }}
            </button>
            <button
              v-if="p3Count > 0"
              type="button"
              class="segmented-item"
              :aria-pressed="sevFilter === 'P3'"
              @click="sevFilter = 'P3'"
            >
              P3 · {{ p3Count }}
            </button>
          </div>
        </div>

        <div v-if="defects.length === 0" class="zero-defects">
          <span v-if="detail.failureCount" class="st-warn">
            本轮有 {{ detail.failureCount }} 个场景包含失败结果，待归并并登记缺陷。
          </span>
          <span v-else>本轮尚未登记独立缺陷。</span>
        </div>

        <div v-else class="defect-list">
          <article
            v-for="d in filteredDefects"
            :key="d.id + d.title"
            class="defect-entry"
            :data-sev="d.severity === 'P0' ? 'P1' : d.severity"
          >
            <div class="defect-row-top">
              <div class="defect-title-wrap">
                <span :class="sevTextClass(d.severity)">{{ sevLabel(d.severity) }}</span>
                <span class="defect-code mono">{{ d.id }}</span>
                <h3 class="defect-h3">{{ d.title }}</h3>
              </div>
              <button
                type="button"
                class="btn-accent-text"
                @click="copyLocalPrompt(d)"
              >
                复制本机修复 Prompt
              </button>
            </div>

            <p v-if="defectMetaText(d)" class="defect-sub">
              {{ defectMetaText(d) }}
            </p>

            <div v-if="d.expected || d.actual" class="compare-box">
              <div>
                <div class="compare-lbl">PRD 预期</div>
                <p>{{ d.expected || "见预期依据" }}</p>
              </div>
              <div>
                <div class="compare-lbl actual">实际表现</div>
                <p>{{ d.actual || "详见证据" }}</p>
              </div>
            </div>

            <p v-if="d.acceptance.length > 0" class="defect-acc">
              <strong>修复验收：</strong>{{ d.acceptance.join("；") }}
            </p>

            <div v-if="d.evidence.length > 0" class="evidence-inline">
              <span class="ev-prefix">核心证据：</span>
              <button
                v-for="(ev, idx) in d.evidence"
                :key="idx"
                type="button"
                class="ev-link"
                :title="ev.path"
                @click="emit('open-file', ev.path)"
              >
                {{ ev.label }}
              </button>
            </div>

            <details
              v-if="d.codeHints.inspected && (d.codeHints.summary || d.codeHints.files.length > 0)"
              class="hint-disclosure"
            >
              <summary>查看源码排查线索（仅供参考）</summary>
              <div class="hint-body">
                {{ d.codeHints.summary }}
                <template v-if="d.codeHints.files.length > 0">
                  参考文件：
                  <code v-for="(f, i) in d.codeHints.files" :key="i" class="mono">{{ f }} </code>
                </template>
              </div>
            </details>
          </article>
        </div>

        <div v-if="sr.envIssuesMarkdown" class="env-box">
          <div class="env-head">环境 / 执行可信度说明（非产品缺陷）</div>
          <div
            class="md-body"
            v-html="renderMd(sr.envIssuesMarkdown)"
            @click="onMarkdownClick"
          ></div>
        </div>
      </section>

      <!-- Default-Collapsed Pending Verification Disclosure -->
      <details
        v-if="pendingCount > 0 || sr.pendingTable || sr.pendingProseMarkdown"
        class="folded-block"
      >
        <summary>
          <div class="folded-summary-main">
            <span class="folded-title">另有 {{ pendingCount }} 项待补验证与未覆盖</span>
            <span v-if="pendingBreakdown" class="folded-sub">{{ pendingBreakdown }}</span>
          </div>
          <span class="folded-cue">
            <span class="cue-closed">点击展开</span>
            <span class="cue-open">收起</span>
          </span>
        </summary>
        <div class="folded-body">
          <div v-if="sr.pendingTable" class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th v-for="(h, i) in sr.pendingTable.headers" :key="i">{{ h }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, rIdx) in sr.pendingTable.rows" :key="rIdx">
                  <td
                    v-for="(cell, cIdx) in row"
                    :key="cIdx"
                    :class="{ mono: cIdx === 0 }"
                  >
                    <span v-html="renderInlineMd(cell)" @click="onMarkdownClick"></span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div
            v-if="sr.pendingProseMarkdown"
            class="md-body"
            style="margin-top: 12px"
            v-html="renderMd(sr.pendingProseMarkdown)"
            @click="onMarkdownClick"
          ></div>
        </div>
      </details>

      <!-- Validation Summary (Compact) -->
      <section
        v-if="sr.validationRows.length > 0 || sr.expectationStatusMarkdown"
        class="ov-sec"
      >
        <div class="sec-head">
          <h2 class="sec-h2">分层验证摘要</h2>
          <button
            v-if="detail.visualComparisons.length > 0"
            type="button"
            class="btn-accent-text"
            @click="emit('go-visual')"
          >
            查看双视口视觉对比 ({{ detail.visualComparisons.length }})
          </button>
        </div>

        <div v-if="sr.validationRows.length > 0" class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width: 150px">验证渠道</th>
                <th>摘要</th>
                <th style="width: 110px">详情</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(vr, idx) in sr.validationRows" :key="idx">
                <td><strong>{{ vr.layer }}</strong></td>
                <td>
                  <span v-html="renderInlineMd(vr.summaryMarkdown)" @click="onMarkdownClick"></span>
                </td>
                <td>
                  <button
                    type="button"
                    class="inline-link"
                    @click="jumpFromValidationLayer(vr.layer)"
                  >
                    查看明细
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div
          v-if="sr.expectationStatusMarkdown"
          class="md-body"
          style="margin-top: 12px"
          v-html="renderMd(sr.expectationStatusMarkdown)"
          @click="onMarkdownClick"
        ></div>
      </section>
    </template>

    <!-- Full Markdown Raw View -->
    <template v-else>
      <section class="ov-sec">
        <p v-if="detail.reportMarkdown" class="field-hint">
          以下为已保存的报告原文。最新提测建议见页面顶部。
        </p>
        <div
          v-if="detail.reportMarkdown"
          class="md-body"
          v-html="renderMd(detail.reportMarkdown)"
          @click="onMarkdownClick"
        ></div>
        <p v-else class="field-hint">该轮尚未生成报告文件。</p>
      </section>
    </template>

    <!-- Same-round Addendums -->
    <section v-if="detail.addendums.length > 0" class="ov-sec">
      <h2 class="sec-h2">同轮补充核验文档</h2>
      <div class="evidence-inline">
        <button
          v-for="add in detail.addendums"
          :key="add.fileName"
          type="button"
          class="ev-link mono"
          @click="emit('open-file', add.fileName)"
        >
          {{ add.fileName }}
        </button>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { marked } from "marked";
import { computed, ref, watch } from "vue";
import {
  api,
  type RunDetailResponse,
  type StructuredDefectItem,
} from "../api";

const props = defineProps<{
  detail: RunDetailResponse;
}>();

const emit = defineEmits<{
  "open-file": [relPath: string];
  "go-details": [layer?: string];
  "go-visual": [];
  "go-cleanup": [];
  notify: [msg: string];
}>();

const viewMode = ref<"structured" | "markdown">("structured");
const sevFilter = ref<"all" | "P1" | "P2" | "P3">("all");

const sr = computed(() => props.detail.structuredReport);

const defects = computed<StructuredDefectItem[]>(() => {
  if (props.detail.structuredDefects && props.detail.structuredDefects.length > 0) {
    return props.detail.structuredDefects;
  }
  // Fallback if backend returned only legacy parsed defects
  return props.detail.structuredReport.defects.map((d) => ({
    id: d.id,
    title: d.title,
    severity: /P0|阻断/i.test(d.severity ?? "")
      ? "P0"
      : /P1|高|严重/i.test(d.severity ?? "")
        ? "P1"
        : /P3|低/i.test(d.severity ?? "")
          ? "P3"
          : "P2",
    status: "open",
    side: "unknown",
    cases: [],
    reqs: [],
    dimensions: [],
    impact: "",
    prdBasis: { ref: "", excerpt: "" },
    repro: { preconditions: "", roles: [], routes: [], apis: [], steps: [], dataNote: "" },
    expected: "",
    actual: d.rawMarkdown,
    acceptance: [],
    evidence: d.evidenceLinks.map((e) => ({ label: e.label, path: e.target, kind: "other" })),
    codeHints: { inspected: false, summary: null, files: [] },
  }));
});

const p1Count = computed(
  () => defects.value.filter((d) => d.severity === "P0" || d.severity === "P1").length,
);
const p2Count = computed(
  () => defects.value.filter((d) => d.severity === "P2").length,
);
const p3Count = computed(
  () => defects.value.filter((d) => d.severity === "P3").length,
);

const filteredDefects = computed(() => {
  if (sevFilter.value === "all") return defects.value;
  if (sevFilter.value === "P1") {
    return defects.value.filter((d) => d.severity === "P0" || d.severity === "P1");
  }
  return defects.value.filter((d) => d.severity === sevFilter.value);
});

const pendingCount = computed(() => {
  const c = props.detail.coverageCounts;
  return c.partial + c.blocked + c.untested + c.pending + c.mixed;
});

const pendingBreakdown = computed(() => {
  const c = props.detail.coverageCounts;
  return [
    c.partial > 0 ? `部分覆盖 ${c.partial}` : "",
    c.blocked > 0 ? `阻塞 ${c.blocked}` : "",
    c.untested > 0 ? `未执行 ${c.untested}` : "",
    c.pending > 0 ? `待确认 ${c.pending}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
});

watch(
  () => [props.detail.runFile.runId, props.detail.activeRound.round],
  () => {
    sevFilter.value = "all";
    viewMode.value = props.detail.structuredReport.hasStructuredFormat
      ? "structured"
      : "markdown";
  },
);

function renderMd(md: string): string {
  return marked.parse(md, { async: false }) as string;
}

function renderInlineMd(md: string): string {
  return marked.parseInline(md, { async: false }) as string;
}

function sevTextClass(sev: string): string {
  if (sev === "P0" || sev === "P1") return "st-fail";
  if (sev === "P2") return "st-warn";
  return "st-info";
}

function sevLabel(sev: string): string {
  if (sev === "P0") return "P0 阻断";
  if (sev === "P1") return "P1 高";
  if (sev === "P2") return "P2 中";
  return "P3 低";
}

function sideZh(side: string): string {
  if (side === "frontend") return "前端";
  if (side === "backend") return "后端";
  if (side === "fullstack") return "前后端";
  return "";
}

function defectMetaText(d: StructuredDefectItem): string {
  return [
    d.reqs.length > 0 ? `需求：${d.reqs.join("、")}` : "",
    sideZh(d.side) ? `归属：${sideZh(d.side)}` : "",
    d.prdBasis.ref ? `预期依据：${d.prdBasis.ref}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function jumpFromValidationLayer(layer: string) {
  if (/视觉/.test(layer) && props.detail.visualComparisons.length > 0) {
    emit("go-visual");
    return;
  }
  if (/单测/.test(layer)) emit("go-details", "unit");
  else if (/冒烟/.test(layer)) emit("go-details", "smoke");
  else if (/接口|DB/i.test(layer)) emit("go-details", "api");
  else if (/UI/i.test(layer)) emit("go-details", "ui");
  else emit("go-details");
}

function onMarkdownClick(e: MouseEvent) {
  const target = (e.target as HTMLElement | null)?.closest("a");
  if (!target) return;
  const href = target.getAttribute("href");
  if (!href || /^(?:https?:|mailto:|#)/i.test(href)) return;
  e.preventDefault();
  const clean = decodeURIComponent(href.split("#")[0]!.split("?")[0]!);
  if (props.detail.detailsFileName && clean === props.detail.detailsFileName) {
    emit("go-details");
    return;
  }
  if (clean === props.detail.cleanupFileName) {
    emit("go-cleanup");
    return;
  }
  emit("open-file", clean);
}

async function copyLocalPrompt(d: StructuredDefectItem) {
  try {
    const res = await api.getLocalFixPrompt(
      props.detail.runFile.runId,
      props.detail.activeRound.round,
      d.id,
    );
    await navigator.clipboard.writeText(res.prompt);
    emit("notify", `已复制 ${d.id} 本机修复 Prompt（直接指向本机报告与证据，未创建额外目录）`);
  } catch {
    const fallback = `请直接阅读本机报告 ${props.detail.runDir}/${props.detail.reportFileName} 中的 ${d.id}（${d.title}）及对应 evidence/ 证据，独立核实根因后实施修复并按验收标准自验。`;
    await navigator.clipboard.writeText(fallback);
    emit("notify", `已复制 ${d.id} 本机修复 Prompt`);
  }
}
</script>

<style scoped>
.overview-stack {
  display: flex;
  flex-direction: column;
}

.overview-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 18px;
}

.overview-meta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: var(--text-sm);
  color: var(--ink-3);
}

.sep {
  color: var(--line-strong);
}

.inline-link {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--accent);
  font-size: var(--text-sm);
  font-weight: 600;
  text-decoration: underline;
  text-underline-offset: 3px;
}

.inline-link:hover {
  color: var(--accent-hover);
}

.ov-sec {
  padding: 20px 0;
  border-top: 1px solid var(--line);
}

.ov-sec:first-of-type {
  padding-top: 4px;
  border-top: none;
}

.sec-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 16px;
}

.sec-h2 {
  margin: 0;
  font-size: var(--text-h);
  font-weight: 600;
  letter-spacing: -0.015em;
  color: var(--ink);
}

.zero-defects {
  padding: 16px 18px;
  background: var(--bg);
  border-left: 3px solid var(--line-strong);
  color: var(--ink-2);
}

.defect-list {
  display: flex;
  flex-direction: column;
}

.defect-entry {
  padding: 20px 0 20px 18px;
  border-top: 1px solid var(--line);
  border-left: 3px solid var(--info);
}

.defect-entry:first-child {
  padding-top: 4px;
  border-top: none;
}

.defect-entry[data-sev="P1"] { border-left-color: var(--fail); }
.defect-entry[data-sev="P2"] { border-left-color: var(--warn); }
.defect-entry[data-sev="P3"] { border-left-color: var(--info); }

.defect-row-top {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px 16px;
  margin-bottom: 6px;
}

.defect-title-wrap {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px 10px;
}

.defect-code {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink-2);
}

.defect-h3 {
  margin: 0;
  font-size: var(--text-body);
  font-weight: 600;
  color: var(--ink);
}

.defect-sub {
  margin: 0 0 12px;
  font-size: var(--text-sm);
  color: var(--ink-3);
}

.compare-box {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 20px;
  padding: 14px 16px;
  margin-bottom: 12px;
  background: var(--bg);
  border-radius: var(--radius-md);
}

.compare-lbl {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink-2);
  margin-bottom: 4px;
}

.compare-lbl.actual {
  color: var(--fail);
}

.compare-box p {
  margin: 0;
  font-size: var(--text-body);
  max-width: 60ch;
}

.defect-acc {
  margin: 0 0 8px;
  font-size: var(--text-body);
  color: var(--ink-2);
  max-width: 65ch;
}

.defect-acc strong {
  color: var(--ink);
}

.evidence-inline {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  margin-top: 6px;
  font-size: var(--text-sm);
}

.ev-prefix {
  color: var(--ink-3);
}

.ev-link {
  border: none;
  background: transparent;
  padding: 2px 0;
  color: var(--accent);
  font-size: var(--text-sm);
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 3px;
}

.ev-link:hover {
  color: var(--accent-hover);
}

.hint-disclosure {
  margin-top: 10px;
}

.hint-disclosure summary {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--accent);
  cursor: pointer;
}

.hint-body {
  margin-top: 8px;
  padding: 10px 14px;
  background: var(--bg);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
  color: var(--ink-2);
}

.env-box {
  margin-top: 20px;
  padding: 14px 16px;
  background: var(--warn-bg);
  border-left: 3px solid var(--warn);
}

.env-head {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--warn);
  margin-bottom: 6px;
}

/* Default-Collapsed Pending Disclosure */
.folded-block {
  border-top: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
}

.folded-block summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 18px 0;
  cursor: pointer;
  list-style: none;
}

.folded-block summary::-webkit-details-marker {
  display: none;
}

.folded-summary-main {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 14px;
}

.folded-title {
  font-size: var(--text-body);
  font-weight: 600;
  color: var(--ink);
}

.folded-sub {
  font-size: var(--text-sm);
  color: var(--ink-3);
  font-variant-numeric: tabular-nums;
}

.folded-cue {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--accent);
  flex-shrink: 0;
}

.folded-block[open] .cue-closed { display: none; }
.folded-block:not([open]) .cue-open { display: none; }

.folded-body {
  padding-bottom: 20px;
}

@media (max-width: 768px) {
  .compare-box {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
