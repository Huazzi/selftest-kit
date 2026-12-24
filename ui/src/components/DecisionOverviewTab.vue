<template>
  <div class="stack-gap">
    <!-- Top View Mode Bar -->
    <div class="overview-bar">
      <div class="overview-bar-left">
        <span class="badge accent mono">{{ detail.reportFileName }}</span>
        <span v-if="detail.detailsFileName" class="badge">双文件结构（简短主报告 + 执行明细）</span>
        <span v-else class="badge">单文件报告</span>
      </div>
      <div class="overview-bar-right">
        <button
          v-if="detail.detailsFileName"
          type="button"
          class="btn btn-sm"
          @click="emit('go-details')"
        >
          查看完整执行明细 →
        </button>
        <div v-if="sr.hasStructuredFormat" class="view-toggle">
          <button
            type="button"
            class="vt-btn"
            :class="{ active: viewMode === 'structured' }"
            @click="viewMode = 'structured'"
          >
            决策视图
          </button>
          <button
            type="button"
            class="vt-btn"
            :class="{ active: viewMode === 'markdown' }"
            @click="viewMode = 'markdown'"
          >
            Markdown 原文
          </button>
        </div>
      </div>
    </div>

    <!-- Structured Decision Overview (Default when modern 5-block report is detected) -->
    <template v-if="sr.hasStructuredFormat && viewMode === 'structured'">
      <!-- 1. Conclusion Summary + Cross-Round Changes -->
      <section class="panel section-card">
        <div class="section-head">
          <h2>1. 结论摘要</h2>
          <div class="head-actions">
            <button
              v-if="detail.coverageRows.length > 0"
              type="button"
              class="btn btn-sm btn-ghost"
              @click="emit('go-details')"
            >
              进入完整覆盖矩阵 ({{ detail.coverageCounts.total }}) →
            </button>
          </div>
        </div>

        <div
          v-if="sr.summaryProseMarkdown"
          class="md-body"
          v-html="renderMd(sr.summaryProseMarkdown)"
          @click="onMarkdownClick"
        ></div>

        <!-- Cross-round change table (R2+) -->
        <div v-if="sr.crossRoundTable" class="subsection">
          <h3 class="sub-heading">跨轮次变化</h3>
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
                    <span
                      class="md-inline"
                      v-html="renderInlineMd(cell)"
                      @click="onMarkdownClick"
                    ></span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- 2. Actionable Defects & Environment Issues -->
      <section
        v-if="sr.defects.length > 0 || sr.envIssuesMarkdown"
        class="panel section-card"
      >
        <div class="section-head">
          <div class="head-title-group">
            <h2>2. 待处理问题</h2>
            <span
              class="badge"
              :class="sr.defects.length > 0 ? 'fail' : 'pass'"
            >
              产品缺陷 {{ sr.defects.length }} 个
            </span>
          </div>
          <span class="field-hint">
            产品缺陷与测试环境问题已隔离；点击「复制给 Agent」可直接用于定位与修复
          </span>
        </div>

        <div v-if="sr.defects.length === 0" class="empty-inline">
          本轮未确认独立产品缺陷。
        </div>

        <!-- Product Defect Cards -->
        <div v-else class="defect-list">
          <article
            v-for="defect in sr.defects"
            :key="defect.id + defect.title"
            class="defect-card"
          >
            <header class="defect-card-head">
              <div class="defect-head-left">
                <span class="badge fail mono">{{ defect.id }}</span>
                <span
                  v-if="defect.severity"
                  class="badge"
                  :class="severityTone(defect.severity)"
                >
                  {{ defect.severity }}
                </span>
                <h3 class="defect-title">{{ defect.title }}</h3>
              </div>
              <button
                type="button"
                class="btn btn-sm"
                @click="copyDefectForAgent(defect)"
              >
                复制给 Agent 修 Bug
              </button>
            </header>

            <dl v-if="defect.fields.length > 0" class="defect-dl">
              <template v-for="(f, idx) in defect.fields" :key="idx">
                <div v-if="!/^核心证据$/.test(f.label)" class="defect-row">
                  <dt>{{ f.label }}</dt>
                  <dd
                    class="md-body defect-dd"
                    v-html="renderMd(f.valueMarkdown)"
                    @click="onMarkdownClick"
                  ></dd>
                </div>
              </template>
            </dl>
            <div
              v-else
              class="md-body"
              v-html="renderMd(defect.rawMarkdown)"
              @click="onMarkdownClick"
            ></div>

            <footer v-if="defect.evidenceLinks.length > 0" class="defect-ev-bar">
              <span class="defect-ev-label">核心证据：</span>
              <div class="ev-link-list">
                <button
                  v-for="(link, lIdx) in defect.evidenceLinks"
                  :key="lIdx"
                  type="button"
                  class="ev-link-btn mono"
                  :title="link.target"
                  @click="emit('open-file', link.target)"
                >
                  {{ link.label }}
                </button>
              </div>
            </footer>
          </article>
        </div>

        <!-- Environment / Credibility Issues (Clearly Separated) -->
        <div v-if="sr.envIssuesMarkdown" class="env-issue-box">
          <div class="env-issue-head">
            <span class="badge warn">环境 / 执行可信度问题</span>
            <span class="field-hint">非产品代码缺陷，但影响测试结论可信度</span>
          </div>
          <div
            class="md-body"
            v-html="renderMd(sr.envIssuesMarkdown)"
            @click="onMarkdownClick"
          ></div>
        </div>
      </section>

      <!-- 3. Pending Verification Gaps -->
      <section
        v-if="sr.pendingTable || sr.pendingProseMarkdown"
        class="panel section-card"
      >
        <div class="section-head">
          <h2>3. 待补验证</h2>
          <span v-if="sr.pendingTable" class="badge warn">
            {{ sr.pendingTable.rows.length }} 组补测建议
          </span>
        </div>

        <div v-if="sr.pendingTable" class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th v-for="(h, i) in sr.pendingTable.headers" :key="i">{{ h }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, rIdx) in sr.pendingTable.rows" :key="rIdx">
                <td v-for="(cell, cIdx) in row" :key="cIdx">
                  <span
                    class="md-inline"
                    v-html="renderInlineMd(cell)"
                    @click="onMarkdownClick"
                  ></span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div
          v-if="sr.pendingProseMarkdown"
          class="md-body"
          style="margin-top: 10px"
          v-html="renderMd(sr.pendingProseMarkdown)"
          @click="onMarkdownClick"
        ></div>
      </section>

      <!-- 4. Layered Validation Summary -->
      <section
        v-if="sr.validationRows.length > 0 || sr.expectationStatusMarkdown"
        class="panel section-card"
      >
        <div class="section-head">
          <h2>4. 验证摘要</h2>
          <div class="head-actions">
            <button
              v-if="detail.visualComparisons.length > 0"
              type="button"
              class="btn btn-sm"
              @click="emit('go-visual')"
            >
              双视口视觉对比 ({{ detail.visualComparisons.length }}) →
            </button>
          </div>
        </div>

        <div v-if="sr.validationRows.length > 0" class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width: 130px">验证层级</th>
                <th>结果摘要</th>
                <th style="width: 110px">下钻</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, idx) in sr.validationRows" :key="idx">
                <td><strong>{{ row.layer }}</strong></td>
                <td>
                  <span
                    class="md-inline"
                    v-html="renderInlineMd(row.summaryMarkdown)"
                    @click="onMarkdownClick"
                  ></span>
                </td>
                <td>
                  <button
                    type="button"
                    class="btn btn-sm btn-ghost"
                    @click="jumpFromValidationLayer(row.layer)"
                  >
                    {{ /视觉/.test(row.layer) && detail.visualComparisons.length > 0 ? "看对比 →" : "看明细 →" }}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-if="sr.expectationStatusMarkdown" class="expect-strip">
          <strong>预期库状态：</strong>
          <span
            class="md-inline"
            v-html="renderInlineMd(sr.expectationStatusMarkdown)"
            @click="onMarkdownClick"
          ></span>
        </div>
      </section>

      <!-- 5. Cleanup Summary Shortcut -->
      <section v-if="sr.cleanupProseMarkdown" class="panel section-card">
        <div class="section-head">
          <h2>5. 数据清理与附件概览</h2>
          <button
            type="button"
            class="btn btn-sm"
            @click="emit('go-cleanup')"
          >
            前往数据清理与 SQL →
          </button>
        </div>
        <div
          class="md-body"
          v-html="renderMd(sr.cleanupProseMarkdown)"
          @click="onMarkdownClick"
        ></div>
      </section>

      <section v-if="sr.timingMarkdown" class="panel section-card">
        <div class="md-body" v-html="renderMd(sr.timingMarkdown)" @click="onMarkdownClick"></div>
      </section>

      <!-- Scope Note Footer -->
      <div v-if="sr.scopeNoteMarkdown" class="scope-note">
        {{ sr.scopeNoteMarkdown }}
      </div>
    </template>

    <!-- Fallback / Raw Markdown View (for legacy reports or when user toggles Markdown 原文) -->
    <template v-else>
      <div
        v-if="!sr.hasStructuredFormat && detail.coverageRows.length > 0"
        class="legacy-hint panel"
      >
        <span>
          当前为早期单文件报告格式，已自动提取
          <strong>{{ detail.coverageCounts.total }}</strong>
          条用例矩阵至「执行明细」页签以便筛选与查看。
        </span>
        <button
          type="button"
          class="btn btn-sm"
          @click="emit('go-details')"
        >
          查看覆盖矩阵 →
        </button>
      </div>

      <div class="panel section-card">
        <div class="section-head">
          <h2>完整自测报告（{{ detail.reportFileName }}）</h2>
          <span class="field-hint">点击正文中的本地证据链接可直接侧栏预览</span>
        </div>
        <div
          v-if="detail.reportMarkdown"
          class="md-body"
          v-html="renderMd(detail.reportMarkdown)"
          @click="onMarkdownClick"
        ></div>
        <div v-else class="field-hint">该轮尚未生成报告文件。</div>
      </div>
    </template>

    <!-- Same-round Addendums -->
    <div v-if="detail.addendums.length > 0" class="panel section-card">
      <div class="section-head">
        <h2>同轮补充核验文档</h2>
      </div>
      <div class="addendum-links">
        <button
          v-for="add in detail.addendums"
          :key="add.fileName"
          type="button"
          class="btn btn-sm mono"
          @click="emit('open-file', add.fileName)"
        >
          {{ add.fileName }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { marked } from "marked";
import { computed, ref, watch } from "vue";
import type { ParsedDefectCard, RunDetailResponse } from "../api";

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

const sr = computed(() => props.detail.structuredReport);

watch(
  () => [props.detail.runFile.runId, props.detail.activeRound.round],
  () => {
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

function severityTone(sev: string): string {
  if (/阻断|严重|高|P0|P1/i.test(sev)) return "fail";
  if (/中|P2/i.test(sev)) return "warn";
  return "";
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

async function copyDefectForAgent(defect: ParsedDefectCard) {
  const header = `请基于以下 selftest 自测缺陷卡片定位并修复问题（runId=${props.detail.runFile.runId}, round=${props.detail.activeRound.round}, branch=${props.detail.runFile.branch}）：\n\n`;
  const text = `${header}${defect.rawMarkdown}`;
  await navigator.clipboard.writeText(text);
  emit("notify", `已复制缺陷卡片 ${defect.id}，可直接粘贴给研发 Agent 修复`);
}
</script>

<style scoped>
.stack-gap {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.overview-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.overview-bar-left,
.overview-bar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.view-toggle {
  display: inline-flex;
  padding: 2px;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
}

.vt-btn {
  padding: 4px 10px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--ink-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.vt-btn.active {
  background: var(--bg-surface);
  color: var(--ink-primary);
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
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

.head-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.subsection {
  margin-top: 14px;
}

.sub-heading {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-secondary);
}

.empty-inline {
  padding: 12px 14px;
  border-radius: var(--radius-md);
  background: var(--pass-bg);
  border: 1px solid var(--pass-border);
  color: var(--pass);
  font-size: 13px;
}

.defect-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.defect-card {
  border: 1px solid var(--fail-border);
  border-left: 4px solid var(--fail);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  overflow: hidden;
}

.defect-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 14px;
  background: var(--fail-bg);
  border-bottom: 1px solid var(--fail-border);
}

.defect-head-left {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.defect-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--ink-primary);
}

.defect-dl {
  margin: 0;
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.defect-row {
  display: grid;
  grid-template-columns: 108px minmax(0, 1fr);
  gap: 10px;
  align-items: baseline;
  font-size: 13px;
}

.defect-row dt {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-secondary);
}

.defect-dd {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
}

.defect-dd :deep(p:first-child) {
  margin-top: 0;
}

.defect-dd :deep(p:last-child) {
  margin-bottom: 0;
}

.defect-ev-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 9px 14px;
  background: var(--bg-canvas);
  border-top: 1px solid var(--border);
}

.defect-ev-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-secondary);
}

.env-issue-box {
  margin-top: 14px;
  padding: 12px 14px;
  border-radius: var(--radius-md);
  background: var(--warn-bg);
  border: 1px solid var(--warn-border);
}

.env-issue-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.expect-strip {
  margin-top: 12px;
  padding: 9px 12px;
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
  border: 1px solid var(--border);
  font-size: 12.5px;
  color: var(--ink-secondary);
}

.scope-note {
  padding: 10px 14px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  color: var(--ink-secondary);
  font-size: 12px;
  line-height: 1.5;
}

.legacy-hint {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  background: var(--accent-soft);
  border-color: #bfdbfe;
  font-size: 13px;
}

.ev-link-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ev-link-btn {
  display: inline-block;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 2px 8px;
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

.addendum-links {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.md-inline :deep(code) {
  padding: 1px 5px;
  border-radius: 3px;
  background: var(--bg-subtle);
  font-family: var(--font-mono);
  font-size: 12px;
}

.md-inline :deep(a) {
  color: var(--accent);
  text-decoration: none;
  border-bottom: 1px dashed rgba(29, 78, 216, 0.45);
}

@media (max-width: 760px) {
  .defect-row {
    grid-template-columns: 1fr;
    gap: 2px;
  }
}
</style>
