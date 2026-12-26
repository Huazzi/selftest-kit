<template>
  <section class="delivery" aria-label="交付与人工复核">
    <div class="delivery-line">
      <strong v-if="previewOnly(delivery)" class="st-warn">仅供预览</strong>
      <strong>{{ delivery.label }}</strong>
      <code class="mono" :title="delivery.revision">{{ delivery.revision.slice(0, 12) }}</code>
      <span>报告{{ reviewLabel[delivery.reportReview] }}</span>
      <button v-if="canReview" type="button" class="btn btn-sm" @click="expanded = !expanded">
        {{ expanded ? "收起" : "复核报告" }}
      </button>
      <button class="btn-accent-text" type="button" :aria-expanded="showHistory" @click="showHistory = !showHistory">
        {{ showHistory ? "收起核证信息" : "核证信息" }}
      </button>
    </div>
    <div v-if="showHistory || delivery.status === 'stale' || delivery.status === 'legacy'">
      {{ delivery.reason }}
    </div>
    <div v-if="showHistory">清单{{ reviewLabel[delivery.charter.status] }}</div>
    <div v-if="showHistory && delivery.lastReview">
      <strong>
        {{ delivery.reportReview === "current" ? "本版" : "上次" }}复核 · {{ delivery.lastReview.by }}
        · {{ new Date(delivery.lastReview.at).toLocaleString("zh-CN") }}
      </strong>
      {{ delivery.lastReview.note }}
    </div>
    <template v-if="expanded && canReview">
      <div>只记录对这版报告的复核。提测建议和数据清理状态保持不变。</div>
      <form class="delivery-line" @submit.prevent="review">
        <input v-model.trim="by" class="input" aria-label="报告审核人" placeholder="审核人" required />
        <input v-model.trim="note" class="input" aria-label="报告复核意见" placeholder="复核意见" required />
        <button class="btn btn-primary" :disabled="busy || !by || !note">确认已复核此版本</button>
      </form>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { api, previewOnly, reviewLabel, type Delivery } from "../api";

const props = defineProps<{ runId: string; round: string; delivery: Delivery }>();
const emit = defineEmits<{ notify: [message: string]; refresh: [] }>();
const expanded = ref(false);
const showHistory = ref(false);
const by = ref("");
const note = ref("");
const busy = ref(false);
const canReview = computed(() => ["verified", "limited"].includes(props.delivery.status) &&
  props.delivery.reportReview !== "current");

async function review() {
  const { runId, round, delivery } = props;
  if (busy.value || !canReview.value || !by.value || !note.value) return;
  if (!window.confirm(`确认已复核 ${runId} ${round}（${delivery.label} · ${delivery.revision.slice(0, 12)}）？\n此操作只记录复核，不批准提测或清理数据。`)) return;
  busy.value = true;
  try {
    await api.reviewReport(runId, round, delivery.revision, by.value, note.value);
    emit("notify", "已记录此版本的报告复核意见");
  } catch (err) {
    emit("notify", err instanceof Error ? err.message : String(err));
  } finally {
    busy.value = false;
    emit("refresh");
  }
}
</script>

<style scoped>
.delivery {
  display: grid;
  overflow-wrap: anywhere;
  gap: 6px;
  margin: -8px 0 20px;
  color: var(--ink-2);
  font-size: var(--text-sm);
}
.delivery-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 14px;
}
.delivery-line .input {
  flex: 1 1 150px;
  min-width: 0;
}
</style>
