<template>
  <div class="cleanup-stack">
    <!-- Shared-Row / Unregistered Cleanup Exceptions -->
    <section
      v-if="detail.roundUnregistered.length > 0"
      class="cleanup-alert"
    >
      <div class="cleanup-alert-head">
        <span class="st-fail">清理例外 · 不可整行删除</span>
        <strong>
          存在 {{ detail.roundUnregistered.length }} 条共享行 / 未登记写操作，需人工核对后局部回退
        </strong>
      </div>
      <div class="exception-list">
        <div
          v-for="(u, i) in detail.roundUnregistered"
          :key="i"
          class="exception-row"
        >
          <div class="exception-top mono">
            <strong>{{ u.table }}</strong>
            <span>{{ u.case }}</span>
            <span class="field-hint">来源：{{ u.createdBy }}</span>
          </div>
          <div class="exception-reason">{{ u.reason }}</div>
          <div v-if="u.hint" class="field-hint">建议：{{ u.hint }}</div>
        </div>
      </div>
    </section>

    <!-- Safe Cleanup SQL (with top-right "sql" -> hover "复制" button) -->
    <section class="cleanup-sec">
      <div class="cleanup-head">
        <div>
          <h2 class="sec-h2">安全清理脚本（{{ detail.cleanupFileName }}）</h2>
          <p
            v-if="detail.roundUnregistered.length || detail.cleanupSql?.startsWith('-- BLOCKED')"
            class="field-hint st-fail"
          >
            禁止执行旧脚本。请核对账本例外、父子表依赖和配置中的删除顺序后重新生成清理脚本。
          </p>
          <p v-else class="field-hint">
            按子表优先与精确主键生成，仅预览不自动执行；人工核对行数在测试库执行后标记已清理。
          </p>
        </div>
        <div class="head-actions">
          <button
            v-if="detail.activeRound.status !== 'cleaned'"
            type="button"
            class="btn btn-primary"
            :disabled="markingCleaned || !detail.cleanupSql || detail.cleanupSql.startsWith('-- BLOCKED')"
            @click="emit('mark-cleaned')"
          >
            {{ markingCleaned ? "更新中..." : "标记本轮已清理" }}
          </button>
          <span v-else class="st-pass">
            已于 {{ formatTime(detail.activeRound.cleanup.executedAt || "") }} 清理
          </span>
        </div>
      </div>

      <div v-if="detail.cleanupSql" class="sql-box">
        <button
          v-if="!detail.cleanupSql.startsWith('-- BLOCKED')"
          type="button"
          class="sql-corner-btn"
          :class="{ copied: sqlCopied }"
          aria-label="复制清理 SQL"
          @click="handleCopySql"
        >
          <span class="lbl-lang">sql</span>
          <span class="lbl-copy">{{ sqlCopied ? "已复制" : "复制" }}</span>
        </button>
        <pre class="code-block sql-pre">{{ detail.cleanupSql }}</pre>
      </div>
      <p v-else class="field-hint">本轮尚未生成清理 SQL。</p>
    </section>

    <!-- External Non-DB Resources -->
    <section v-if="detail.externalResources" class="cleanup-sec">
      <div class="cleanup-head">
        <div>
          <h2 class="sec-h2">外部非 DB 资源清单</h2>
          <p class="field-hint">SQL 无法覆盖的 ES / 云盘 / OSS 资源，需人工核对清理。</p>
        </div>
        <button
          type="button"
          class="btn-accent-text"
          @click="emit('open-file', detail.externalResources.filePath)"
        >
          查看原 JSON
        </button>
      </div>

      <div v-for="group in externalGroups" :key="group.key" class="ext-group">
        <h3 class="sub-h3">{{ group.title }}（{{ group.items.length }} 项）</h3>
        <div v-if="group.items.length > 0" class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width: 220px">资源标识</th>
                <th>说明 / 名称</th>
                <th style="width: 220px">创建方式 / 清理提示</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(item, idx) in group.items" :key="idx">
                <td class="mono">
                  <strong>{{ item.primaryId }}</strong>
                  <div v-if="item.subIds.length > 0" class="field-hint">
                    子项：{{ item.subIds.join(", ") }}
                  </div>
                </td>
                <td>{{ item.label }}</td>
                <td>
                  <div v-if="item.createdBy">{{ item.createdBy }}</div>
                  <div v-if="item.cleanup" class="field-hint">清理：{{ item.cleanup }}</div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- DB Write Ledger -->
    <section class="cleanup-sec">
      <div class="cleanup-head">
        <h2 class="sec-h2">
          本轮数据库新建行账本（共 {{ detail.roundRecords.length }} 条）
        </h2>
      </div>
      <p v-if="detail.roundRecords.length === 0" class="field-hint">
        本轮未登记数据库写操作记录。
      </p>
      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>数据表</th>
              <th>记录 ID</th>
              <th>关联场景</th>
              <th>父级联关系</th>
              <th>来源</th>
              <th>数据标记</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(rec, idx) in detail.roundRecords" :key="idx">
              <td class="mono"><strong>{{ rec.table }}</strong></td>
              <td class="mono">{{ rec.id }}</td>
              <td class="mono">{{ rec.case }}</td>
              <td class="mono">
                <span v-if="rec.parent" class="st-info">{{ rec.parent }}</span>
                <span v-else class="field-hint">主表</span>
              </td>
              <td class="mono">{{ rec.createdBy }}</td>
              <td class="mono">{{ rec.marker || "-" }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- Round Attachments Index -->
    <section v-if="detail.roundAttachments.length > 0" class="cleanup-sec">
      <div class="cleanup-head">
        <h2 class="sec-h2">本轮附件索引（{{ detail.roundAttachments.length }} 份）</h2>
        <span class="field-hint">点击任意附件在抽屉预览</span>
      </div>
      <div class="attachment-list">
        <button
          v-for="att in detail.roundAttachments"
          :key="att.relPath"
          type="button"
          class="attachment-row"
          @click="emit('open-file', att.relPath)"
        >
          <span class="mono att-name" :title="att.name">{{ att.name }}</span>
          <span class="att-meta">
            <span>{{ att.kind }}</span>
            <span class="mono num">{{ formatBytes(att.size) }}</span>
          </span>
        </button>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import type { RunDetailResponse } from "../api";

const props = defineProps<{
  detail: RunDetailResponse;
  markingCleaned: boolean;
}>();

const emit = defineEmits<{
  "open-file": [relPath: string];
  "copy-sql": [];
  "mark-cleaned": [];
}>();

const sqlCopied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | null = null;

function handleCopySql() {
  emit("copy-sql");
  sqlCopied.value = true;
  if (copyTimer) clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    sqlCopied.value = false;
  }, 1800);
}

interface NormalizedExtItem {
  primaryId: string;
  subIds: string[];
  label: string;
  createdBy: string;
  cleanup: string;
}

const externalGroups = computed(() => {
  const data = props.detail.externalResources?.data;
  if (!data) return [];

  const titleMap: Record<string, string> = {
    es: "Elasticsearch 索引资源",
    cloud: "云盘 / 对象存储资源",
    oss: "OSS 对象存储资源",
    redis: "Redis 缓存键",
  };

  const groups: Array<{ key: string; title: string; items: NormalizedExtItem[] }> = [];

  for (const [key, rawVal] of Object.entries(data)) {
    const arr = Array.isArray(rawVal) ? rawVal : [rawVal];
    const items: NormalizedExtItem[] = arr.map((entry, idx) => {
      if (!entry || typeof entry !== "object") {
        return {
          primaryId: `#${idx + 1}`,
          subIds: [],
          label: String(entry),
          createdBy: "",
          cleanup: "",
        };
      }
      const obj = entry as Record<string, unknown>;
      const primaryId = String(
        obj.questionId ?? obj.objectId ?? obj.id ?? obj.key ?? `#${idx + 1}`,
      );
      const subIds: string[] = [];
      for (const field of ["subIds", "childIds", "fileIds", "ids"]) {
        if (Array.isArray(obj[field])) {
          subIds.push(...(obj[field] as unknown[]).map((v) => String(v)));
        }
      }
      const label = String(
        obj.title ?? obj.name ?? obj.label ?? obj.desc ?? obj.path ?? JSON.stringify(obj),
      );
      const createdBy = String(obj.createdBy ?? obj.case ?? obj.source ?? "");
      const cleanup = String(obj.cleanup ?? obj.cleanupHint ?? obj.note ?? "");
      return { primaryId, subIds, label, createdBy, cleanup };
    });

    groups.push({
      key,
      title: titleMap[key.toLowerCase()] ?? key,
      items,
    });
  }
  return groups;
});

function formatTime(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}
</script>

<style scoped>
.cleanup-stack {
  display: flex;
  flex-direction: column;
}

.cleanup-alert {
  padding: 16px 20px;
  margin-bottom: 24px;
  background: var(--fail-bg);
  border-left: 3px solid var(--fail);
}

.cleanup-alert-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px 12px;
  margin-bottom: 10px;
}

.exception-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.exception-row {
  padding-top: 8px;
  border-top: 1px solid var(--fail-border);
}

.exception-top {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: var(--text-sm);
}

.exception-reason {
  margin-top: 2px;
  font-size: var(--text-body);
}

.cleanup-sec {
  padding: 24px 0;
  border-top: 1px solid var(--line);
}

.cleanup-sec:first-child {
  padding-top: 0;
  border-top: none;
}

.cleanup-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px 16px;
  margin-bottom: 14px;
}

.sec-h2 {
  margin: 0;
  font-size: var(--text-h);
  font-weight: 600;
  color: var(--ink);
}

.sub-h3 {
  margin: 16px 0 8px;
  font-size: var(--text-body);
  font-weight: 600;
  color: var(--ink);
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.sql-box {
  position: relative;
}

.sql-pre {
  padding-right: 76px;
  max-height: 440px;
}

.sql-corner-btn {
  position: absolute;
  top: 10px;
  right: 10px;
  padding: 3px 9px;
  border-radius: var(--radius-md);
  border: 1px solid transparent;
  background: transparent;
  color: var(--ink-3);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  line-height: 1.3;
  transition: background-color 160ms var(--ease), color 160ms var(--ease), border-color 160ms var(--ease);
}

.sql-corner-btn .lbl-copy {
  display: none;
  font-family: var(--font-sans);
  font-weight: 600;
}

.sql-box:hover .sql-corner-btn,
.sql-corner-btn:focus-visible,
.sql-corner-btn.copied {
  background: var(--surface);
  border-color: var(--line-strong);
  color: var(--accent);
}

.sql-box:hover .sql-corner-btn .lbl-lang,
.sql-corner-btn:focus-visible .lbl-lang,
.sql-corner-btn.copied .lbl-lang {
  display: none;
}

.sql-box:hover .sql-corner-btn .lbl-copy,
.sql-corner-btn:focus-visible .lbl-copy,
.sql-corner-btn.copied .lbl-copy {
  display: inline;
}

.attachment-list {
  border-top: 1px solid var(--line);
}

.attachment-row {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 4px;
  border: none;
  border-bottom: 1px solid var(--line);
  background: transparent;
  text-align: left;
  transition: background-color 160ms var(--ease);
}

.attachment-row:hover {
  background: var(--bg);
}

.att-name {
  font-size: var(--text-sm);
  color: var(--accent);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.att-meta {
  display: inline-flex;
  align-items: center;
  gap: 14px;
  font-size: var(--text-sm);
  color: var(--ink-3);
  flex-shrink: 0;
}
</style>
