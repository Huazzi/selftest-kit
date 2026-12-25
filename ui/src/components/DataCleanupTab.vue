<template>
  <div class="stack-gap">
    <!-- 1. Shared-Row / Unregistered Cleanup Exceptions (Red Alert) -->
    <div
      v-if="detail.roundUnregistered.length > 0"
      class="panel exception-banner"
    >
      <div class="exception-head">
        <span class="badge fail">清理例外 · 不可整行删除</span>
        <strong>
          存在 {{ detail.roundUnregistered.length }} 条共享行 / 未登记写操作，需人工核对后局部回退
        </strong>
      </div>
      <div class="exception-list">
        <div
          v-for="(u, i) in detail.roundUnregistered"
          :key="i"
          class="exception-item"
        >
          <div class="exception-item-top mono">
            <strong>{{ u.table }}</strong>
            <span class="badge">{{ u.case }}</span>
            <span>来源：{{ u.createdBy }}</span>
          </div>
          <div class="exception-reason">{{ u.reason }}</div>
          <div v-if="u.hint" class="exception-hint">建议：{{ u.hint }}</div>
        </div>
      </div>
    </div>

    <!-- 2. External Non-DB Resources (ES / Cloud / OSS — NOT covered by SQL) -->
    <section
      v-if="detail.externalResources"
      class="panel section-card external-card"
    >
      <div class="section-head">
        <div class="head-title-group">
          <h2>外部非 DB 资源清单</h2>
          <span class="badge warn">SQL 覆盖不到 · 需人工清理</span>
        </div>
        <button
          type="button"
          class="btn btn-sm mono"
          @click="emit('open-file', detail.externalResources.filePath)"
        >
          查看原 JSON
        </button>
      </div>

      <div class="external-groups">
        <div
          v-for="group in externalGroups"
          :key="group.key"
          class="external-group"
        >
          <div class="external-group-head">
            <strong>{{ group.title }}</strong>
            <span class="badge mono">{{ group.items.length }} 项</span>
          </div>

          <div v-if="group.items.length > 0" class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th style="width: 240px">资源标识</th>
                  <th>说明 / 名称</th>
                  <th style="width: 220px">创建方式 / 清理提示</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(item, idx) in group.items" :key="idx">
                  <td class="mono ext-id-cell">
                    <div><strong>{{ item.primaryId }}</strong></div>
                    <div v-if="item.subIds.length > 0" class="ext-sub-ids">
                      子项：{{ item.subIds.join(", ") }}
                    </div>
                  </td>
                  <td class="ext-name-cell">{{ item.label }}</td>
                  <td class="ext-meta-cell">
                    <div v-if="item.createdBy">{{ item.createdBy }}</div>
                    <div v-if="item.cleanup" class="field-hint">清理：{{ item.cleanup }}</div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>

    <!-- 3. DB Write Ledger -->
    <section class="panel section-card">
      <div class="section-head">
        <h2>
          本轮 DB 新建行登记账本（{{ detail.activeRound.round }} · 共 {{ detail.roundRecords.length }} 条）
        </h2>
      </div>
      <div v-if="detail.roundRecords.length === 0" class="field-hint">
        本轮未登记数据库写操作记录。
      </div>
      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>数据表</th>
              <th>记录 ID</th>
              <th>关联用例</th>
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
                <span v-if="rec.parent" class="badge accent">
                  子表 → {{ rec.parent }}
                </span>
                <span v-else class="field-hint">主表</span>
              </td>
              <td class="mono">{{ rec.createdBy }}</td>
              <td class="mono">{{ rec.marker || "-" }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 4. Safe Cleanup SQL -->
    <section class="panel section-card">
      <div class="section-head">
        <div>
          <h2>安全清理 SQL（{{ detail.cleanupFileName }}）</h2>
          <div v-if="detail.roundUnregistered.length || detail.cleanupSql?.startsWith('-- BLOCKED')" class="field-hint">
            禁止执行旧脚本。请核对账本例外后重新生成 SQL。
          </div>
          <div v-else class="field-hint">
            严格按子表优先与 WHERE id IN (...) 生成，仅生成不自动执行；请在测试库核对行数手工执行后点击标记已清理。
          </div>
        </div>
        <div class="head-actions">
          <button
            v-if="detail.cleanupSql && !detail.cleanupSql.startsWith('-- BLOCKED')"
            type="button"
            class="btn btn-sm"
            @click="emit('copy-sql')"
          >
            复制 SQL
          </button>
          <button
            v-if="detail.activeRound.status !== 'cleaned'"
            type="button"
            class="btn btn-sm btn-primary"
            :disabled="markingCleaned || !detail.cleanupSql || detail.cleanupSql.startsWith('-- BLOCKED')"
            @click="emit('mark-cleaned')"
          >
            {{ markingCleaned ? "更新中..." : "标记本轮已清理" }}
          </button>
          <span v-else class="badge pass">
            已于 {{ formatTime(detail.activeRound.cleanup.executedAt || "") }} 清理
          </span>
        </div>
      </div>
      <pre v-if="detail.cleanupSql" class="code-block">{{ detail.cleanupSql }}</pre>
      <div v-else class="field-hint">本轮尚未生成清理 SQL。</div>
    </section>

    <!-- 5. Round Attachments Index -->
    <section
      v-if="detail.roundAttachments.length > 0"
      class="panel section-card"
    >
      <div class="section-head">
        <h2>本轮附件索引（{{ detail.roundAttachments.length }} 份）</h2>
        <span class="field-hint">点击任意附件在右侧抽屉直接查看</span>
      </div>
      <div class="attachment-grid">
        <button
          v-for="att in detail.roundAttachments"
          :key="att.relPath"
          type="button"
          class="attachment-card"
          @click="emit('open-file', att.relPath)"
        >
          <div class="attachment-top">
            <span class="badge">{{ att.kind }}</span>
            <span class="mono att-size">{{ formatBytes(att.size) }}</span>
          </div>
          <div class="mono att-name" :title="att.name">{{ att.name }}</div>
        </button>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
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
      const subIds = Array.isArray(obj.childIds)
        ? obj.childIds.map(String)
        : [];
      const label = String(
        obj.fileName ??
          obj.metadataFileName ??
          obj.name ??
          obj.marker ??
          obj.note ??
          JSON.stringify(obj),
      );
      return {
        primaryId,
        subIds,
        label,
        createdBy: typeof obj.createdBy === "string" ? obj.createdBy : "",
        cleanup: typeof obj.cleanup === "string" ? obj.cleanup : "",
      };
    });
    groups.push({
      key,
      title: titleMap[key.toLowerCase()] ?? key,
      items,
    });
  }

  return groups;
});

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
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
}

.exception-banner {
  padding: 14px 16px;
  background: var(--fail-bg);
  border-color: var(--fail-border);
  border-left: 4px solid var(--fail);
}

.exception-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  color: var(--fail);
  font-size: 13.5px;
  margin-bottom: 10px;
}

.exception-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.exception-item {
  padding: 10px 12px;
  background: var(--bg-surface);
  border: 1px solid var(--fail-border);
  border-radius: var(--radius-md);
  font-size: 12.5px;
}

.exception-item-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 4px;
}

.exception-reason {
  color: var(--ink-primary);
  line-height: 1.5;
}

.exception-hint {
  margin-top: 4px;
  color: var(--ink-secondary);
}

.external-card {
  border-left: 4px solid var(--warn);
}

.external-groups {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.external-group-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  font-size: 13px;
}

.ext-id-cell {
  word-break: break-all;
  font-size: 12px;
}

.ext-sub-ids {
  margin-top: 3px;
  font-size: 11px;
  color: var(--ink-secondary);
}

.ext-name-cell {
  word-break: break-all;
  font-size: 12.5px;
}

.ext-meta-cell {
  font-size: 12px;
  color: var(--ink-secondary);
}

.attachment-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 10px;
}

.attachment-card {
  text-align: left;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.attachment-card:hover {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.attachment-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.att-size {
  font-size: 11px;
  color: var(--ink-muted);
}

.att-name {
  font-size: 12px;
  color: var(--ink-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
