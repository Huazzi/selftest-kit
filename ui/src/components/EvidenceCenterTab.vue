<template>
  <div class="stack-gap">
    <!-- Top Recursive Evidence Verify Bar -->
    <div v-if="detail.evidenceVerify || detail.assertionCoverage" class="panel verify-bar">
      <div v-if="detail.evidenceVerify" class="verify-left">
        <span
          class="badge"
          :class="detail.evidenceVerify.ok ? 'pass' : 'fail'"
        >
          文件与脱敏检查 {{ detail.evidenceVerify.ok ? "通过" : "发现异常" }}
        </span>
        <span class="mono verify-stat">
          链接 {{ detail.evidenceVerify.validLinks.length }}/{{ detail.evidenceVerify.totalLocalLinks }} 有效
          · 缺失 {{ detail.evidenceVerify.missingLinks.length }}
          · 空文件 {{ detail.evidenceVerify.emptyFiles.length }}
          · 越界 {{ detail.evidenceVerify.escapedPaths.length }}
          · 脱敏扫描 {{ detail.evidenceVerify.sanitize.scannedFiles }} 文件（{{ detail.evidenceVerify.sanitize.clean ? "无告警" : "有告警" }}）
        </span>
      </div>
      <span v-else class="field-hint">报告尚未生成，文件与脱敏检查待执行。</span>
      <button type="button" class="btn btn-sm" @click="emit('reload')">
        重新核查
      </button>
    </div>

    <section v-for="group in actionGroups" :key="group.label" class="panel section-card">
      <div class="section-head">
        <h2>断言材料 · {{ group.label }}（{{ group.items.length }} 项）</h2>
      </div>
      <div class="table-wrap">
        <table class="data-table action-table">
          <thead>
            <tr><th>场景 / 断言</th><th>验证内容</th><th>原因</th><th>下一步</th></tr>
          </thead>
          <tbody>
            <tr v-for="(item, index) in group.items" :key="index">
              <td class="mono">
                {{ item.caseId }}<span v-if="item.assertionId"> / {{ item.assertionId }}</span>
              </td>
              <td>{{ item.text }}</td>
              <td>{{ item.reason }}</td>
              <td>{{ item.next }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- Mode Switcher: Visual Dual-Viewport Comparison vs All/Core Evidence Files -->
    <div class="center-mode-bar">
      <div class="mode-tabs" role="tablist">
        <button
          type="button"
          class="mode-tab"
          :class="{ active: activeView === 'files' }"
          @click="activeView = 'files'"
        >
          证据文件库
          <span class="mode-count mono">{{ detail.evidenceFiles.length }}</span>
        </button>
        <button
          v-if="detail.visualComparisons.length > 0"
          type="button"
          class="mode-tab"
          :class="{ active: activeView === 'visual' }"
          @click="activeView = 'visual'"
        >
          双视口视觉对比
          <span class="mode-count mono">{{ detail.visualComparisons.length }} 组</span>
        </button>
      </div>

      <!-- Core vs All toggle (when viewing files) -->
      <div v-if="activeView === 'files'" class="scope-controls">
        <div class="scope-pills">
          <button
            type="button"
            class="scope-btn"
            :class="{ active: scopeMode === 'referenced' }"
            @click="scopeMode = 'referenced'"
          >
            仅看报告引用 ({{ referencedCount }})
          </button>
          <button
            type="button"
            class="scope-btn"
            :class="{ active: scopeMode === 'all' }"
            @click="scopeMode = 'all'"
          >
            全部证据 ({{ detail.evidenceFiles.length }})
          </button>
        </div>
      </div>
    </div>

    <!-- VIEW A: Side-by-Side Dual-Viewport Visual Comparison -->
    <template v-if="activeView === 'visual' && detail.visualComparisons.length > 0">
      <div class="visual-compare-list">
        <article
          v-for="(item, idx) in detail.visualComparisons"
          :key="idx"
          class="panel visual-pair-card"
        >
          <header class="visual-pair-head">
            <div class="visual-pair-title">
              <strong>{{ item.state }}</strong>
              <span class="badge mono">{{ item.leftViewport }} vs {{ item.rightViewport }}</span>
            </div>
            <button
              v-if="item.leftPath && item.rightPath"
              type="button"
              class="btn btn-sm"
              @click="emit('open-dual-lightbox', item)"
            >
              全屏并排对比
            </button>
          </header>

          <div class="visual-pair-grid">
            <div class="vp-slot">
              <div class="vp-slot-head">
                <span class="badge accent mono">{{ item.leftViewport }}</span>
                <span class="mono vp-filename" :title="item.leftPath">{{ item.leftLabel || item.leftPath }}</span>
              </div>
              <button
                v-if="item.leftPath"
                type="button"
                class="vp-img-btn"
                @click="emit('open-lightbox', item.leftPath)"
              >
                <img
                  :src="api.runFileUrl(detail.runFile.runId, item.leftPath)"
                  :alt="`${item.state} ${item.leftViewport}`"
                  loading="lazy"
                />
              </button>
              <div v-else class="vp-missing">未提供该视口截图</div>
            </div>

            <div class="vp-slot">
              <div class="vp-slot-head">
                <span class="badge accent mono">{{ item.rightViewport }}</span>
                <span class="mono vp-filename" :title="item.rightPath">{{ item.rightLabel || item.rightPath }}</span>
              </div>
              <button
                v-if="item.rightPath"
                type="button"
                class="vp-img-btn"
                @click="emit('open-lightbox', item.rightPath)"
              >
                <img
                  :src="api.runFileUrl(detail.runFile.runId, item.rightPath)"
                  :alt="`${item.state} ${item.rightViewport}`"
                  loading="lazy"
                />
              </button>
              <div v-else class="vp-missing">未提供该视口截图</div>
            </div>
          </div>
        </article>
      </div>
    </template>

    <!-- VIEW B: Curated / Full Evidence File Browser -->
    <template v-else>
      <div class="ev-toolbar">
        <div class="filter-chips">
          <button
            v-for="cat in evidenceCategories"
            :key="cat.key"
            type="button"
            class="chip"
            :class="{ active: evCatFilter === cat.key }"
            @click="evCatFilter = cat.key"
          >
            {{ cat.label }} ({{ cat.count }})
          </button>
        </div>

        <div class="ev-right-filters">
          <select v-model="casePrefixFilter" class="select prefix-select mono">
            <option value="all">全部用例前缀</option>
            <option v-for="p in availablePrefixes" :key="p.prefix" :value="p.prefix">
              {{ p.prefix }} ({{ p.count }})
            </option>
          </select>
          <input
            v-model="evSearchQuery"
            class="input ev-search-input"
            type="search"
            placeholder="按文件名或关键词筛选..."
          />
        </div>
      </div>

      <!-- Images grid -->
      <div
        v-if="filteredImages.length > 0 && (evCatFilter === 'all' || evCatFilter === 'image')"
        class="panel section-card"
      >
        <div class="section-head">
          <h2>截图画廊（{{ filteredImages.length }} 张，点击全屏灯箱）</h2>
          <button
            v-if="detail.visualComparisons.length > 0"
            type="button"
            class="btn btn-sm"
            @click="activeView = 'visual'"
          >
            切换双视口并排对比 ({{ detail.visualComparisons.length }} 组) →
          </button>
        </div>
        <div class="thumb-grid">
          <button
            v-for="img in filteredImages"
            :key="img.relPath"
            type="button"
            class="thumb-card"
            @click="emit('open-lightbox', img.relPath)"
          >
            <img
              :src="api.runFileUrl(detail.runFile.runId, img.relPath)"
              :alt="img.name"
              loading="lazy"
            />
            <div class="thumb-foot">
              <span class="thumb-caption mono" :title="img.name">{{ img.name }}</span>
              <span v-if="img.referenced" class="ref-dot" title="已被报告或明细引用"></span>
            </div>
          </button>
        </div>
      </div>

      <!-- Non-image evidence table -->
      <div v-if="filteredNonImages.length > 0" class="panel section-card">
        <div class="section-head">
          <h2>接口、数据库与日志证据（{{ filteredNonImages.length }} 份）</h2>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>文件名</th>
                <th style="width: 104px">用例归属</th>
                <th style="width: 104px">类型</th>
                <th style="width: 84px">大小</th>
                <th style="width: 84px">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="f in filteredNonImages" :key="f.relPath">
                <td class="mono file-name-cell">
                  <span v-if="f.referenced" class="ref-dot" title="已被报告或明细引用"></span>
                  <span>{{ f.name }}</span>
                </td>
                <td class="mono">
                  <span v-if="f.casePrefix !== 'OTHER'" class="badge">{{ f.casePrefix }}</span>
                  <span v-else class="field-hint">-</span>
                </td>
                <td><span class="badge">{{ categoryLabel(f.category) }}</span></td>
                <td class="mono">{{ formatBytes(f.size) }}</td>
                <td>
                  <button
                    type="button"
                    class="btn btn-sm"
                    @click="emit('open-file', f.relPath)"
                  >
                    查看
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div
        v-if="filteredImages.length === 0 && filteredNonImages.length === 0"
        class="panel empty-panel"
      >
        当前筛选条件下无匹配证据。
        <button
          v-if="scopeMode === 'referenced'"
          type="button"
          class="btn btn-sm"
          style="margin-left: 8px"
          @click="scopeMode = 'all'"
        >
          切换到全部证据 ({{ detail.evidenceFiles.length }})
        </button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  api,
  type EvidenceFileItem,
  type RunDetailResponse,
  type VisualComparisonItem,
} from "../api";

const props = defineProps<{
  detail: RunDetailResponse;
  initialView?: "files" | "visual";
}>();

const emit = defineEmits<{
  "open-file": [relPath: string];
  "open-lightbox": [relPath: string];
  "open-dual-lightbox": [pair: VisualComparisonItem];
  reload: [];
}>();

const activeView = ref<"files" | "visual">("files");
const scopeMode = ref<"referenced" | "all">("referenced");
const evCatFilter = ref<string>("all");
const casePrefixFilter = ref<string>("all");
const evSearchQuery = ref("");

const actionGroups = computed(() => {
  const coverage = props.detail.assertionCoverage;
  return [
    { label: "待补证", items: coverage?.supplements ?? [] },
    { label: "待核对证据归属或接口契约", items: coverage?.reviews ?? [] },
  ].filter((group) => group.items.length);
});

const referencedCount = computed(
  () => props.detail.evidenceFiles.filter((f) => f.referenced).length,
);

function resetDefaults() {
  evCatFilter.value = "all";
  casePrefixFilter.value = "all";
  evSearchQuery.value = "";
  // Auto-select "仅看报告引用" when there are many files so 400+ files aren't overwhelming
  scopeMode.value =
    props.detail.evidenceFiles.length > 60 && referencedCount.value > 0
      ? "referenced"
      : "all";
  if (props.initialView === "visual" && props.detail.visualComparisons.length > 0) {
    activeView.value = "visual";
  } else {
    activeView.value = "files";
  }
}

watch(
  () => [props.detail.runFile.runId, props.detail.activeRound.round],
  () => resetDefaults(),
  { immediate: true },
);

watch(
  () => props.initialView,
  (v) => {
    if (v === "visual" && props.detail.visualComparisons.length > 0) {
      activeView.value = "visual";
    } else if (v === "files") {
      activeView.value = "files";
    }
  },
);

const scopedFiles = computed(() => {
  if (scopeMode.value === "referenced") {
    return props.detail.evidenceFiles.filter((f) => f.referenced);
  }
  return props.detail.evidenceFiles;
});

const availablePrefixes = computed(() => {
  const map = new Map<string, number>();
  for (const f of scopedFiles.value) {
    map.set(f.casePrefix, (map.get(f.casePrefix) ?? 0) + 1);
  }
  return Array.from(map.entries())
    .sort((a, b) => {
      if (a[0] === "OTHER") return 1;
      if (b[0] === "OTHER") return -1;
      return a[0].localeCompare(b[0]);
    })
    .map(([prefix, count]) => ({ prefix, count }));
});

const evidenceCategories = computed(() => {
  const files = scopedFiles.value;
  return [
    { key: "all", label: "全部", count: files.length },
    {
      key: "image",
      label: "截图",
      count: files.filter((f) => f.category === "image").length,
    },
    {
      key: "api-json",
      label: "接口证据",
      count: files.filter((f) => f.category === "api-json").length,
    },
    {
      key: "db-json",
      label: "DB 快照",
      count: files.filter((f) => f.category === "db-json").length,
    },
    {
      key: "json",
      label: "其他 JSON",
      count: files.filter((f) => f.category === "json").length,
    },
    {
      key: "log",
      label: "日志/文本",
      count: files.filter((f) => f.category === "log" || f.category === "other")
        .length,
    },
  ];
});

function matchesCommonFilters(f: EvidenceFileItem): boolean {
  if (casePrefixFilter.value !== "all" && f.casePrefix !== casePrefixFilter.value) {
    return false;
  }
  const q = evSearchQuery.value.trim().toLowerCase();
  if (q && !f.name.toLowerCase().includes(q) && !f.casePrefix.toLowerCase().includes(q)) {
    return false;
  }
  return true;
}

const filteredImages = computed(() =>
  scopedFiles.value.filter(
    (f) => f.category === "image" && matchesCommonFilters(f),
  ),
);

const filteredNonImages = computed(() => {
  const files = scopedFiles.value.filter(
    (f) => f.category !== "image" && matchesCommonFilters(f),
  );
  if (evCatFilter.value === "all") return files;
  if (evCatFilter.value === "image") return [];
  if (evCatFilter.value === "log") {
    return files.filter((f) => f.category === "log" || f.category === "other");
  }
  return files.filter((f) => f.category === evCatFilter.value);
});

function categoryLabel(c: EvidenceFileItem["category"]): string {
  const map: Record<EvidenceFileItem["category"], string> = {
    image: "截图",
    "api-json": "接口证据",
    "db-json": "DB 快照",
    json: "JSON",
    log: "日志/文本",
    other: "其他",
  };
  return map[c];
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
</script>

<style scoped>
.stack-gap {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.verify-bar {
  padding: 10px 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.verify-left {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.verify-stat {
  font-size: 12px;
  color: var(--ink-secondary);
}

.action-table td {
  overflow-wrap: anywhere;
}

.action-table td:first-child {
  white-space: nowrap;
}

.center-mode-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.mode-tabs {
  display: inline-flex;
  padding: 3px;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  gap: 4px;
}

.mode-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--ink-secondary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}

.mode-tab.active {
  background: var(--bg-surface);
  color: var(--ink-primary);
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
}

.mode-count {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-subtle);
  color: var(--ink-secondary);
}

.scope-pills {
  display: inline-flex;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-md);
  overflow: hidden;
}

.scope-btn {
  padding: 5px 10px;
  border: none;
  background: var(--bg-surface);
  color: var(--ink-secondary);
  font-size: 12px;
  cursor: pointer;
}

.scope-btn.active {
  background: var(--accent);
  color: #ffffff;
  font-weight: 500;
}

/* Dual-Viewport Visual Comparison */
.visual-compare-list {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.visual-pair-card {
  padding: 14px 16px;
}

.visual-pair-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.visual-pair-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
}

.visual-pair-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.vp-slot {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.vp-slot-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.vp-filename {
  font-size: 11.5px;
  color: var(--ink-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.vp-img-btn {
  padding: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  overflow: hidden;
  background: #ffffff;
  cursor: zoom-in;
}

.vp-img-btn:hover {
  border-color: var(--accent);
}

.vp-img-btn img {
  display: block;
  width: 100%;
  height: 240px;
  object-fit: contain;
  background: #f8fafc;
}

.vp-missing {
  height: 180px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--ink-muted);
  font-size: 12.5px;
}

/* File Browser */
.ev-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.filter-chips {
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

.ev-right-filters {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.prefix-select {
  width: 170px;
}

.ev-search-input {
  width: 210px;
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

.thumb-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  gap: 12px;
}

.thumb-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
  padding: 6px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 6px;
  text-align: left;
}

.thumb-card:hover {
  border-color: var(--accent);
}

.thumb-card img {
  width: 100%;
  height: 130px;
  object-fit: cover;
  border-radius: var(--radius-sm);
  background: #ffffff;
}

.thumb-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.thumb-caption {
  font-size: 11.5px;
  color: var(--ink-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-name-cell {
  display: flex;
  align-items: center;
  gap: 6px;
}

.ref-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  flex-shrink: 0;
}

.empty-panel {
  padding: 28px 16px;
  text-align: center;
  color: var(--ink-secondary);
  font-size: 13px;
}

@media (max-width: 900px) {
  .visual-pair-grid {
    grid-template-columns: 1fr;
  }
}
</style>
