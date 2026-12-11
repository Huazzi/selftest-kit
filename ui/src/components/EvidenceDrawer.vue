<template>
  <div v-if="open" class="drawer-backdrop" @click.self="emit('close')">
    <aside class="drawer-panel" role="dialog" aria-label="证据详情">
      <header class="drawer-header">
        <div class="drawer-title-group">
          <span class="badge accent mono">{{ fileKindLabel }}</span>
          <h3 class="drawer-title mono" :title="relPath">{{ fileName }}</h3>
        </div>
        <div class="drawer-actions">
          <button
            v-if="textContent"
            class="btn btn-sm"
            @click="copyContent"
          >
            {{ copied ? "已复制" : "复制内容" }}
          </button>
          <button class="btn btn-sm btn-ghost" @click="emit('close')">关闭</button>
        </div>
      </header>

      <div class="drawer-path mono">{{ relPath }}</div>

      <div class="drawer-body">
        <div v-if="loading" class="drawer-state">加载中...</div>
        <div v-else-if="errorMsg" class="drawer-error">{{ errorMsg }}</div>

        <!-- Image preview -->
        <div v-else-if="isImage" class="image-preview-wrap">
          <img :src="fileUrl" :alt="fileName" class="drawer-image" @click="emit('lightbox', relPath)" />
          <div class="field-hint">点击图片可全屏放大查看</div>
        </div>

        <!-- Structured API Probe Evidence JSON -->
        <div v-else-if="apiEvidence" class="api-ev-wrap">
          <div class="api-ev-head">
            <span class="badge mono accent">{{ apiEvidence.request.method }}</span>
            <span class="mono api-ev-url">{{ apiEvidence.request.url }}</span>
            <span
              class="badge mono"
              :class="apiEvidence.response.status >= 400 || apiEvidence.response.sessionExpired ? 'fail' : 'pass'"
            >
              HTTP {{ apiEvidence.response.status }}
            </span>
            <span class="badge mono">{{ apiEvidence.meta.durationMs }}ms</span>
          </div>

          <div v-if="apiEvidence.response.headers" class="kv-strip">
            <span
              v-for="(val, key) in apiEvidence.response.headers"
              :key="key"
              class="kv-chip mono"
            >
              <strong>{{ key }}:</strong> {{ val }}
            </span>
          </div>

          <div v-if="apiEvidence.assertions?.length" class="ev-section">
            <div class="ev-section-title">断言结果</div>
            <div class="assertion-list">
              <div
                v-for="(a, idx) in apiEvidence.assertions"
                :key="idx"
                class="assertion-row"
              >
                <span class="badge" :class="a.passed ? 'pass' : 'fail'">
                  {{ a.passed ? "通过" : "失败" }}
                </span>
                <span class="mono">{{ a.expression }}</span>
                <span class="assertion-actual mono">
                  实际={{ a.actual }}
                </span>
              </div>
            </div>
          </div>

          <div v-if="apiEvidence.ledger" class="ev-section">
            <div class="ev-section-title">写操作自动记账</div>
            <span
              class="badge mono"
              :class="apiEvidence.ledger.registered ? 'pass' : 'warn'"
            >
              {{
                apiEvidence.ledger.registered
                  ? `已登记 ${apiEvidence.ledger.table}:${apiEvidence.ledger.id}`
                  : apiEvidence.ledger.warning
              }}
            </span>
          </div>

          <div v-if="apiEvidence.request.body !== undefined" class="ev-section">
            <div class="ev-section-title">请求体</div>
            <pre class="code-block">{{ formatJson(apiEvidence.request.body) }}</pre>
          </div>

          <div class="ev-section">
            <div class="ev-section-title">响应体（已精准脱敏）</div>
            <pre class="code-block">{{ formatJson(apiEvidence.response.body) }}</pre>
          </div>
        </div>

        <!-- Generic JSON / DB snapshot with optional Diff -->
        <div v-else-if="parsedJson !== null" class="json-ev-wrap">
          <div v-if="comparableJsonFiles.length > 0" class="diff-toolbar">
            <label class="diff-label">与另一份 JSON 对比：</label>
            <select v-model="compareTarget" class="select diff-select">
              <option value="">不对比（查看原 JSON）</option>
              <option
                v-for="f in comparableJsonFiles"
                :key="f.relPath"
                :value="f.relPath"
              >
                {{ f.name }}
              </option>
            </select>
          </div>

          <div v-if="compareTarget && diffEntries" class="diff-box">
            <div class="diff-summary">
              <span v-if="diffEntries.length === 0" class="badge pass">
                两份 JSON 字段完全一致（0 处差异）
              </span>
              <span v-else class="badge warn">
                共发现 {{ diffEntries.length }} 处字段差异
              </span>
            </div>
            <div v-if="diffEntries.length > 0" class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>字段路径</th>
                  <th>当前文件</th>
                  <th>对比文件</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="d in diffEntries" :key="d.path">
                  <td class="mono">{{ d.path }}</td>
                  <td class="mono diff-left">{{ d.left }}</td>
                  <td class="mono diff-right">{{ d.right }}</td>
                </tr>
              </tbody>
            </table>
            </div>
          </div>

          <pre v-else class="code-block">{{ formatJson(parsedJson) }}</pre>
        </div>

        <!-- Markdown -->
        <div
          v-else-if="isMarkdown"
          class="md-body"
          v-html="renderedMarkdown"
        ></div>

        <!-- Plain text / log / SQL -->
        <pre v-else class="code-block">{{ textContent }}</pre>
      </div>
    </aside>
  </div>
</template>

<script setup lang="ts">
import { marked } from "marked";
import { computed, ref, watch } from "vue";
import { api, type EvidenceFileItem } from "../api";

interface ApiEvidenceShape {
  meta: { durationMs: number; auth?: { mode: string; role?: string } };
  request: { method: string; url: string; body?: unknown };
  response: {
    status: number;
    sessionExpired?: boolean;
    headers?: Record<string, string>;
    body: unknown;
  };
  assertions?: Array<{
    expression: string;
    passed: boolean;
    expected: string;
    actual: string;
  }>;
  ledger?: {
    registered: boolean;
    table: string;
    id?: string;
    warning?: string;
  };
}

const props = defineProps<{
  open: boolean;
  runId: string;
  relPath: string;
  allJsonFiles: EvidenceFileItem[];
}>();

const emit = defineEmits<{
  close: [];
  lightbox: [relPath: string];
}>();

const loading = ref(false);
const errorMsg = ref("");
const textContent = ref("");
const parsedJson = ref<unknown>(null);
const copied = ref(false);
const compareTarget = ref("");
const compareJson = ref<unknown>(null);

const fileName = computed(() => props.relPath.split("/").pop() || props.relPath);
const ext = computed(() => {
  const m = fileName.value.toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? `.${m[1]}` : "";
});

const isImage = computed(() =>
  [".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"].includes(ext.value),
);
const isMarkdown = computed(() => ext.value === ".md");
const fileUrl = computed(() => api.runFileUrl(props.runId, props.relPath));

const apiEvidence = computed<ApiEvidenceShape | null>(() => {
  const obj = parsedJson.value as Record<string, unknown> | null;
  if (
    obj &&
    typeof obj === "object" &&
    !Array.isArray(obj) &&
    obj.meta &&
    obj.request &&
    obj.response
  ) {
    return obj as unknown as ApiEvidenceShape;
  }
  return null;
});

const fileKindLabel = computed(() => {
  if (isImage.value) return "截图";
  if (apiEvidence.value) return "接口证据";
  if (parsedJson.value !== null) return "JSON";
  if (isMarkdown.value) return "Markdown";
  if (ext.value === ".sql") return "SQL";
  return "文本";
});

const comparableJsonFiles = computed(() =>
  props.allJsonFiles.filter((f) => f.relPath !== props.relPath),
);

const renderedMarkdown = computed(() => {
  if (!isMarkdown.value || !textContent.value) return "";
  return marked.parse(textContent.value, { async: false }) as string;
});

function formatJson(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

function flattenObject(
  val: unknown,
  prefix = "",
  out: Record<string, string> = {},
): Record<string, string> {
  if (val === null || val === undefined || typeof val !== "object") {
    out[prefix || "<root>"] = JSON.stringify(val);
    return out;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) {
      out[prefix || "<root>"] = "[]";
      return out;
    }
    val.forEach((item, idx) =>
      flattenObject(item, prefix ? `${prefix}[${idx}]` : `[${idx}]`, out),
    );
    return out;
  }
  const entries = Object.entries(val as Record<string, unknown>);
  if (entries.length === 0) {
    out[prefix || "<root>"] = "{}";
    return out;
  }
  for (const [k, v] of entries) {
    flattenObject(v, prefix ? `${prefix}.${k}` : k, out);
  }
  return out;
}

const diffEntries = computed(() => {
  if (!compareTarget.value || parsedJson.value === null || compareJson.value === null) {
    return null;
  }
  const left = flattenObject(parsedJson.value);
  const right = flattenObject(compareJson.value);
  const allKeys = Array.from(
    new Set([...Object.keys(left), ...Object.keys(right)]),
  ).sort();
  const diffs: Array<{ path: string; left: string; right: string }> = [];
  for (const k of allKeys) {
    if (left[k] !== right[k]) {
      diffs.push({
        path: k,
        left: left[k] ?? "(缺失)",
        right: right[k] ?? "(缺失)",
      });
    }
  }
  return diffs;
});

async function loadFile() {
  if (!props.open || !props.relPath) return;
  errorMsg.value = "";
  textContent.value = "";
  parsedJson.value = null;
  compareTarget.value = "";
  compareJson.value = null;

  if (isImage.value) return;

  loading.value = true;
  try {
    const res = await fetch(fileUrl.value);
    if (!res.ok) {
      throw new Error(`无法加载文件 (${res.status})`);
    }
    const text = await res.text();
    textContent.value = text;
    if (ext.value === ".json" || ext.value === ".har") {
      try {
        parsedJson.value = JSON.parse(text);
      } catch {
        parsedJson.value = null;
      }
    }
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.open, props.runId, props.relPath],
  () => {
    void loadFile();
  },
  { immediate: true },
);

watch(compareTarget, async (target) => {
  compareJson.value = null;
  if (!target) return;
  try {
    const res = await fetch(api.runFileUrl(props.runId, target));
    if (res.ok) {
      compareJson.value = await res.json();
    }
  } catch {
    compareJson.value = null;
  }
});

async function copyContent() {
  if (!textContent.value) return;
  try {
    await navigator.clipboard.writeText(textContent.value);
    copied.value = true;
    setTimeout(() => {
      copied.value = false;
    }, 1500);
  } catch {
    // ignore
  }
}
</script>

<style scoped>
.drawer-backdrop {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: rgba(15, 23, 42, 0.32);
  display: flex;
  justify-content: flex-end;
}

.drawer-panel {
  width: min(620px, 92vw);
  height: 100%;
  background: var(--bg-surface);
  border-left: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.drawer-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
}

.drawer-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.drawer-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.drawer-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.drawer-path {
  padding: 6px 16px;
  background: var(--bg-canvas);
  border-bottom: 1px solid var(--border);
  font-size: 11.5px;
  color: var(--ink-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.drawer-body {
  flex: 1;
  overflow: auto;
  padding: 16px;
}

.drawer-state {
  color: var(--ink-secondary);
  padding: 24px 0;
  text-align: center;
}

.drawer-error {
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: var(--fail-bg);
  border: 1px solid var(--fail-border);
  color: var(--fail);
  font-size: 13px;
}

.image-preview-wrap {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.drawer-image {
  max-width: 100%;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  cursor: zoom-in;
}

.api-ev-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}

.api-ev-url {
  font-size: 12.5px;
  word-break: break-all;
  color: var(--ink-primary);
}

.kv-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 12px;
}

.kv-chip {
  padding: 2px 8px;
  font-size: 11.5px;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--ink-secondary);
}

.ev-section {
  margin-top: 14px;
}

.ev-section-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-secondary);
  margin-bottom: 6px;
}

.assertion-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.assertion-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  font-size: 12.5px;
}

.assertion-actual {
  margin-left: auto;
  color: var(--ink-secondary);
  font-size: 12px;
}

.diff-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}

.diff-label {
  font-size: 12.5px;
  color: var(--ink-secondary);
  white-space: nowrap;
}

.diff-select {
  max-width: 300px;
}

.diff-summary {
  margin-bottom: 10px;
}

.diff-left {
  color: var(--fail);
  word-break: break-all;
  font-size: 12px;
}

.diff-right {
  color: var(--pass);
  word-break: break-all;
  font-size: 12px;
}
</style>
