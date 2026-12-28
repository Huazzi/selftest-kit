<template>
  <div class="export-backdrop" role="dialog" aria-modal="true" aria-label="导出与分享" @click.self="emit('close')">
    <div class="export-sheet">
      <header class="export-head">
        <h2 class="export-title">导出与分享</h2>
        <button type="button" class="btn btn-ghost" @click="emit('close')">关闭</button>
      </header>

      <div v-if="loading" class="export-body">
        <p class="export-muted">正在加载导出预览与安全门禁检查...</p>
      </div>

      <div v-else-if="loadError" class="export-body">
        <div class="safety-banner is-fail">{{ loadError }}</div>
      </div>

      <template v-else-if="preview">
        <div class="export-body">
          <div class="preview-strip">
            <div>
              <strong v-if="previewOnly(preview.delivery)" class="st-warn">仅供预览 · </strong>
              <strong>{{ preview.delivery.label }}</strong> · 报告{{ reviewLabel[preview.delivery.reportReview] }}
              · <code class="mono" :title="preview.delivery.revision">{{ preview.delivery.revision.slice(0, 12) }}</code>
            </div>
            <div v-if="preview.delivery.status === 'stale' || preview.delivery.status === 'legacy'">
              请先核对并刷新主报告，严格核证通过后重新审阅。
            </div>
          </div>
          <div class="segmented segmented-full" role="group" aria-label="导出产物类型">
            <button
              type="button"
              class="segmented-item"
              :aria-pressed="mode === 'overview'"
              @click="mode = 'overview'"
            >
              测试总览 HTML（给人看）
            </button>
            <button
              type="button"
              class="segmented-item"
              :aria-pressed="mode === 'bugs'"
              @click="mode = 'bugs'"
            >
              缺陷交接包 .zip（给开发 Agent）
            </button>
          </div>

          <!-- Mode 1: Overview HTML -->
          <div v-if="mode === 'overview'" class="export-pane">
            <div class="preview-strip">
              <div>
                <strong>输出文件：</strong>
                <code class="mono">{{ preview.overview.fileName }}</code>（单文件离线可用，支持打印 PDF）
              </div>
              <div>
                <strong>{{ preview.overview.verdictHeadline }}</strong>
                {{ preview.overview.verdictReason }}
              </div>
              <div v-if="preview.overview.verifiedScope">已验证{{ preview.overview.verifiedScope }}，未发现异常。</div>
              <div class="num">
                <strong>预计体积：</strong>
                {{ formatSize(imageMode === "defects" ? preview.overview.estimatedHtmlBytesDefects : preview.overview.estimatedHtmlBytesNone) }}
                <span v-if="imageMode === 'defects'">（内联 {{ preview.overview.imageCount }} 张缺陷截图）</span>
                <span v-else>（纯文字无图版）</span>
              </div>
            </div>

            <details v-if="preview.overview.textSummary" class="group-brief">
              <summary>预览群简报</summary>
              <p>{{ preview.overview.textSummary }}</p>
            </details>

            <div class="opt-group">
              <span class="opt-label">截图内联策略</span>
              <div>
                <div class="segmented" role="group" aria-label="截图内联策略">
                  <button
                    type="button"
                    class="segmented-item"
                    :aria-pressed="imageMode === 'defects'"
                    @click="imageMode = 'defects'"
                  >
                    仅含缺陷截图（推荐）
                  </button>
                  <button
                    type="button"
                    class="segmented-item"
                    :aria-pressed="imageMode === 'none'"
                    @click="imageMode = 'none'"
                  >
                    纯文字无图版（{{ formatSize(preview.overview.estimatedHtmlBytesNone) }}）
                  </button>
                </div>
              </div>
            </div>

            <div
              class="safety-banner"
              :class="htmlSafety?.ok ? 'is-pass' : 'is-fail'"
            >
              <template v-if="htmlSafety?.ok">
                总览文本检查通过。
                <template v-if="imageMode === 'defects' && preview.overview.imageCount > 0">
                  包含 {{ preview.overview.imageCount }} 张截图，外发前建议快速目检确认无敏感账号信息。
                </template>
              </template>
              <template v-else>
                外发安全门禁拦截：发现 {{ htmlSafety?.issueCount }} 项未脱敏或受限引用，请先处理后再导出。
              </template>
            </div>
          </div>

          <!-- Mode 2: Bug Handoff Zip -->
          <div v-else class="export-pane">
            <div v-if="preview.bugs.allDefects.length === 0" class="preview-strip">
              本轮尚未登记缺陷，暂无可导出的缺陷交接包。
            </div>

            <template v-else>
              <div class="preview-strip">
                <strong>{{ preview.overview.verdictHeadline }}</strong>
                {{ preview.overview.verdictReason }}
              </div>
              <div class="bugs-pick-head">
                <span class="opt-label">
                  选择要交接的问题卡（统一生成 <code class="mono">bugs.md + evidence/</code>）
                </span>
                <div class="segmented" role="group" aria-label="快速勾选">
                  <button type="button" class="segmented-item" :aria-pressed="quickPick === 'all'" @click="applyQuickPick('all')">全部</button>
                  <button type="button" class="segmented-item" :aria-pressed="quickPick === 'frontend'" @click="applyQuickPick('frontend')">仅前端</button>
                  <button type="button" class="segmented-item" :aria-pressed="quickPick === 'backend'" @click="applyQuickPick('backend')">仅后端</button>
                  <button type="button" class="segmented-item" :aria-pressed="quickPick === 'p1'" @click="applyQuickPick('p1')">仅 P0/P1</button>
                </div>
              </div>

              <div class="bug-check-list">
                <label
                  v-for="d in preview.bugs.allDefects"
                  :key="d.id"
                  class="bug-check-row"
                >
                  <input
                    type="checkbox"
                    :value="d.id"
                    :checked="selectedIds.includes(d.id)"
                    @change="toggleBug(d.id)"
                  />
                  <div class="bug-check-main">
                    <div class="bug-check-title">
                      <span :class="sevClass(d.severity)">{{ d.severity }}</span>
                      <code class="mono bug-id">{{ d.id }}</code>
                      <span v-if="d.impactKind === 'advice'">体验建议</span>
                      <span v-if="d.status === 'fixed'">已修复</span>
                      <span v-else-if="d.status === 'wontfix'">暂不修复</span>
                      <span v-else-if="d.status === 'not_retested'">待复测</span>
                      <span>{{ d.title }}</span>
                    </div>
                    <div class="bug-check-meta">
                      {{ sideText(d.side) }} · 关联 {{ d.evidenceCount }} 份证据
                      <span v-if="d.cases.length > 0">· 场景 {{ d.cases.join("、") }}</span>
                    </div>
                  </div>
                </label>
              </div>

              <div v-if="!updatingBugs && !bugsError" class="preview-strip">
                <div>
                  <strong>导出包名</strong>
                  <code class="mono">{{ liveBugsPreview.fileName }}</code>
                </div>
                <div class="num">
                  <strong>打包范围</strong>
                  <template v-if="selectedIds.length > 0">
                    已选 {{ selectedIds.length }} 张问题卡，打包 {{ liveBugsPreview.evidenceCount }} 份关联证据（自动过滤 {{ liveBugsPreview.filteredOutCount }} 份无关证据，约 {{ formatSize(liveBugsPreview.estimatedZipBytes) }}）
                  </template>
                  <template v-else>请至少勾选 1 张问题卡</template>
                </div>
                <div>
                  <strong>包内结构：</strong>
                  <code class="mono">bugs.md</code>（含复现路径和验收点）+ <code class="mono">evidence/</code>
                </div>
              </div>

              <div v-if="updatingBugs" class="export-muted" role="status">正在核对所选缺陷及附件…</div>
              <div v-else-if="bugsError" class="safety-banner is-fail" role="alert">{{ bugsError }}</div>
              <div
                v-else-if="selectedIds.length"
                class="safety-banner"
                :class="liveBugsPreview.safety.ok ? 'is-pass' : 'is-fail'"
              >
                <template v-if="liveBugsPreview.safety.ok">
                  所选缺陷及附件检查通过。
                  <template v-if="liveBugsPreview.safety.imageCount">
                    包内含 {{ liveBugsPreview.safety.imageCount }} 张截图，外发前请目检。
                  </template>
                </template>
                <template v-else>
                  所选缺陷有 {{ liveBugsPreview.safety.issueCount }} 项受限内容，请核对证据后重新预览。
                </template>
              </div>
            </template>
          </div>
        </div>

        <footer class="export-foot">
          <template v-if="mode === 'overview'">
            <button
              type="button"
              class="btn btn-ghost"
              :disabled="copying || !preview.overview.textSafety.ok"
              @click="copyGroupSummary"
            >
              {{ copying ? "复制中..." : "复制群简报" }}
            </button>
            <button
              type="button"
              class="btn btn-primary"
              :disabled="downloading || !htmlSafety?.ok"
              @click="downloadOverview"
            >
              {{ downloading ? "导出中..." : "下载总览 HTML" }}
            </button>
          </template>
          <template v-else>
            <button
              type="button"
              class="btn btn-primary"
              :disabled="!canDownloadBugs"
              @click="downloadBugs"
            >
              {{ downloading ? "打包中..." : `下载缺陷包 (.zip · 已选 ${selectedIds.length} 项)` }}
            </button>
          </template>
        </footer>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import {
  api,
  previewOnly,
  reviewLabel,
  type ExportPreviewResponse,
  type ExportSafetyInfo,
} from "../api";

const props = defineProps<{
  runId: string;
  round: string;
}>();

const emit = defineEmits<{
  close: [refresh?: boolean];
  notify: [msg: string];
}>();

const loading = ref(true);
const loadError = ref("");
const downloading = ref(false);
const copying = ref(false);
const mode = ref<"overview" | "bugs">("overview");
const imageMode = ref<"defects" | "none">("defects");
const quickPick = ref<"all" | "frontend" | "backend" | "p1" | "custom">("all");
const preview = ref<ExportPreviewResponse | null>(null);
const selectedIds = ref<string[]>([]);
const htmlSafety = computed(() => imageMode.value === "none"
  ? preview.value?.overview.textSafety : preview.value?.overview.safety);
const updatingBugs = ref(false);
const bugsError = ref("");

const liveBugsPreview = ref<{
  fileName: string;
  evidenceCount: number;
  filteredOutCount: number;
  estimatedZipBytes: number;
  safety: ExportSafetyInfo;
}>({
  fileName: "bugs.zip",
  evidenceCount: 0,
  filteredOutCount: 0,
  estimatedZipBytes: 0,
  safety: { ok: false, imageCount: 0, issueCount: 0 },
});

const canDownloadBugs = computed(() => selectedIds.value.length > 0 && !updatingBugs.value &&
  !downloading.value && !bugsError.value && liveBugsPreview.value.safety.ok);

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sevClass(sev: string): string {
  if (sev === "P0" || sev === "P1") return "st-fail";
  if (sev === "P2") return "st-warn";
  return "st-info";
}

function sideText(side: string): string {
  if (side === "frontend") return "前端";
  if (side === "backend") return "后端";
  if (side === "fullstack") return "前后端";
  return "待确认归属";
}

async function refreshBugsPreview() {
  if (!preview.value) return;
  // Selection changes replace the array. Ignore any late response for a previous selection.
  const selection = selectedIds.value;
  updatingBugs.value = selection.length > 0;
  bugsError.value = "";
  if (!selection.length) {
    liveBugsPreview.value = {
      fileName: preview.value.bugs.fileName,
      evidenceCount: 0,
      filteredOutCount: preview.value.bugs.totalEvidenceInRound,
      estimatedZipBytes: 0,
      safety: { ok: false, imageCount: 0, issueCount: 0 },
    };
    return;
  }
  try {
    const res = await api.previewBugsExport(props.runId, props.round, {
      revision: preview.value.delivery.revision,
      bugIds: selection,
      layout: "flat",
    });
    if (selection !== selectedIds.value) return;
    liveBugsPreview.value = {
      fileName: res.fileName,
      evidenceCount: res.evidenceCount,
      filteredOutCount: res.filteredOutCount,
      estimatedZipBytes: res.estimatedZipBytes,
      safety: res.safety,
    };
  } catch (err) {
    if (selection === selectedIds.value) {
      bugsError.value = err instanceof Error ? err.message : String(err);
    }
  } finally {
    if (selection === selectedIds.value) updatingBugs.value = false;
  }
}

function toggleBug(id: string) {
  quickPick.value = "custom";
  if (selectedIds.value.includes(id)) {
    selectedIds.value = selectedIds.value.filter((x) => x !== id);
  } else {
    selectedIds.value = [...selectedIds.value, id];
  }
  void refreshBugsPreview();
}

function applyQuickPick(kind: "all" | "frontend" | "backend" | "p1") {
  if (!preview.value) return;
  quickPick.value = kind;
  const list = preview.value.bugs.allDefects;
  if (kind === "all") {
    selectedIds.value = list.map((d) => d.id);
  } else if (kind === "p1") {
    selectedIds.value = list
      .filter((d) => d.severity === "P0" || d.severity === "P1")
      .map((d) => d.id);
  } else {
    selectedIds.value = list
      .filter((d) => d.side === kind || d.side === "fullstack")
      .map((d) => d.id);
  }
  void refreshBugsPreview();
}

async function copyGroupSummary() {
  if (!preview.value?.overview.textSafety.ok || copying.value) return;
  copying.value = true;
  try {
    const { textSummary } = await api.getOverviewText(props.runId, props.round, preview.value.delivery.revision);
    if (preview.value.overview.textSummary !== textSummary) {
      emit("notify", "预览后简报已更新，请重新预览后复制。");
      emit("close", true);
    } else {
      await navigator.clipboard.writeText(textSummary);
      emit("notify", "已复制飞书群简报文本到剪贴板");
    }
  } catch (err) {
    emit("notify", `复制失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    copying.value = false;
  }
}

async function downloadOverview() {
  if (!preview.value || !htmlSafety.value?.ok || downloading.value) return;
  downloading.value = true;
  try {
    await api.downloadOverviewHtml(
      props.runId,
      props.round,
      imageMode.value,
      preview.value.overview.fileName,
      preview.value.delivery.revision,
    );
    emit("notify", `已导出 ${preview.value.overview.fileName}`);
    emit("close");
  } catch (err) {
    emit("notify", `导出失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    downloading.value = false;
  }
}

async function downloadBugs() {
  if (!preview.value || !canDownloadBugs.value) return;
  downloading.value = true;
  try {
    await api.downloadBugsZip(
      props.runId,
      props.round,
      { bugIds: selectedIds.value, layout: "flat", revision: preview.value.delivery.revision },
      liveBugsPreview.value.fileName,
    );
    emit("notify", `已导出 ${liveBugsPreview.value.fileName}`);
    emit("close");
  } catch (err) {
    emit("notify", `导出失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    downloading.value = false;
  }
}

onMounted(async () => {
  try {
    const res = await api.getExportPreview(props.runId, props.round);
    preview.value = res;
    selectedIds.value = [...res.bugs.includedIds];
    quickPick.value = selectedIds.value.length === res.bugs.allDefects.length ? "all" : "custom";
    liveBugsPreview.value = {
      fileName: res.bugs.fileName,
      evidenceCount: res.bugs.evidenceCount,
      filteredOutCount: res.bugs.filteredOutCount,
      estimatedZipBytes: res.bugs.estimatedZipBytes,
      safety: res.bugs.safety,
    };
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
});
</script>

<style scoped>
.group-brief summary {
  cursor: pointer;
  color: var(--accent);
  font-size: var(--text-sm);
  font-weight: 600;
}

.group-brief p {
  white-space: pre-line;
  overflow-wrap: anywhere;
  font-size: var(--text-body);
}

.export-backdrop {
  position: fixed;
  inset: 0;
  z-index: 150;
  background: rgba(17, 24, 28, 0.56);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.export-sheet {
  width: min(640px, 100%);
  max-height: 90vh;
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-lg);
  overflow: hidden;
}

.export-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 18px 24px;
  border-bottom: 1px solid var(--line);
}

.export-title {
  margin: 0;
  font-size: var(--text-h);
  font-weight: 600;
}

.export-body {
  padding: 24px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.export-muted {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--ink-3);
}

.export-pane {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.preview-strip {
  overflow-wrap: anywhere;
  padding: 14px 16px;
  background: var(--bg);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
  color: var(--ink-2);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.preview-strip strong {
  color: var(--ink);
}

.opt-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.opt-label {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink-2);
}

.bugs-pick-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.bug-check-list {
  border-top: 1px solid var(--line);
  max-height: 240px;
  overflow-y: auto;
}

.bug-check-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 11px 0;
  border-bottom: 1px solid var(--line);
  cursor: pointer;
}

.bug-check-row input[type="checkbox"] {
  margin-top: 4px;
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
  flex-shrink: 0;
}

.bug-check-main {
  flex: 1;
  min-width: 0;
}

.bug-check-title {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 8px;
  font-size: var(--text-body);
  font-weight: 500;
  color: var(--ink);
}

.bug-id {
  font-size: var(--text-sm);
  color: var(--ink-2);
  font-weight: 600;
}

.bug-check-meta {
  font-size: var(--text-sm);
  color: var(--ink-3);
  margin-top: 2px;
}

.safety-banner {
  padding: 12px 14px;
  font-size: var(--text-sm);
  color: var(--ink);
  border-left: 3px solid var(--pass);
  background: var(--pass-bg);
}

.safety-banner.is-fail {
  border-left-color: var(--fail);
  background: var(--fail-bg);
  color: var(--fail);
}

.export-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 12px;
  padding: 16px 24px;
  border-top: 1px solid var(--line);
  background: var(--bg);
}
</style>
