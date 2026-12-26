<template>
  <div class="live-shell">
    <!-- Sticky Live Header -->
    <header class="live-header">
      <div class="live-inner">
        <div class="live-head-row">
          <div class="live-title-group">
            <div class="live-title-line">
              <span class="badge" :class="statusTone">
                <span v-if="isRunning" class="pulse-dot"></span>
                {{ statusLabel }}
              </span>
              <h1>{{ session.title }}</h1>
            </div>
            <div class="live-meta mono">
              <span>会话: {{ session.sessionId }}</span>
              <span v-if="session.disk.linkedRunId">
                runId: {{ session.disk.linkedRunId }}
                <template v-if="session.disk.linkedRound">
                  ({{ session.disk.linkedRound }})
                </template>
              </span>
              <span v-if="session.disk.stepCount > 0">
                已记录步骤: {{ session.disk.stepCount }}
              </span>
              <span>开始于 {{ formatTime(session.startedAt) }}</span>
            </div>
          </div>

          <div class="live-head-actions">
            <button
              v-if="session.disk.linkedRunId && session.disk.reportExists"
              type="button"
              class="btn btn-sm btn-primary"
              @click="emit('open-report', session.disk.linkedRunId!, session.disk.linkedRound || undefined)"
            >
              查看决策报告 →
            </button>
            <button
              v-if="isRunning || session.status === 'waiting_approval'"
              type="button"
              class="btn btn-sm"
              :disabled="interrupting"
              @click="handleInterrupt"
            >
              {{ interrupting ? "中断中..." : "中断本轮" }}
            </button>
          </div>
        </div>

        <!-- 6-Stage Visual Stepper -->
        <div class="stage-stepper">
          <div
            v-for="(st, idx) in stages"
            :key="st.key"
            class="stage-step"
            :class="{
              done: idx < currentStageIndex,
              active: idx === currentStageIndex,
            }"
          >
            <span class="stage-num mono">{{ idx + 1 }}</span>
            <span class="stage-name">{{ st.label }}</span>
          </div>
        </div>
      </div>
    </header>

    <!-- Scrollable Execution Feed -->
    <div ref="feedEl" class="live-body">
      <div class="live-inner stack-gap">
        <!-- Pending Approval Alert Cards -->
        <section
          v-for="ap in session.pendingApprovals"
          :key="String(ap.rpcId)"
          class="panel approval-card"
          :class="{ danger: ap.outsideWorkspace }"
        >
          <div class="approval-head">
            <span class="badge" :class="ap.outsideWorkspace ? 'fail' : 'warn'">
              {{ ap.outsideWorkspace ? "高风险 · 疑似越界修改源码" : "等待你的审批确认" }}
            </span>
            <strong>{{ ap.summary }}</strong>
          </div>
          <div v-if="ap.command" class="code-block" style="margin: 8px 0">
            {{ ap.command }}
          </div>
          <div v-if="ap.cwd" class="field-hint mono">工作目录：{{ ap.cwd }}</div>
          <div v-if="ap.files?.length" class="field-hint mono">
            涉及路径：{{ ap.files.join("、") }}
          </div>
          <div v-if="ap.reason" class="field-hint">说明：{{ ap.reason }}</div>
          <div class="approval-actions">
            <button
              type="button"
              class="btn btn-sm btn-primary"
              :disabled="approving"
              @click="handleApproval(ap.rpcId, 'accept')"
            >
              允许本次
            </button>
            <button
              v-if="!ap.outsideWorkspace"
              type="button"
              class="btn btn-sm"
              :disabled="approving"
              @click="handleApproval(ap.rpcId, 'acceptForSession')"
            >
              本会话允许
            </button>
            <button
              type="button"
              class="btn btn-sm"
              :disabled="approving"
              @click="handleApproval(ap.rpcId, 'decline')"
            >
              拒绝
            </button>
          </div>
        </section>

        <!-- Visual Human Gate 1 Card (when charter.md is ready and awaiting confirmation) -->
        <section
          v-if="showGate1Card"
          class="panel gate1-card"
        >
          <div class="gate1-head">
            <div>
              <span class="badge accent">人工闸门 1 · 待确认自测清单</span>
              <h2 style="margin: 6px 0 2px; font-size: 15px">
                {{ session.disk.linkedRunId }} · {{ session.disk.linkedRound }}
                · {{ session.disk.charterRevision?.slice(0, 12) || "无法核对版本" }}
              </h2>
            </div>
            <button
              type="button"
              class="btn btn-sm"
              @click="expandCharter = !expandCharter"
            >
              {{ expandCharter ? "收起清单 ▲" : "展开查看 charter.md ▼" }}
            </button>
          </div>

          <p v-if="session.disk.charterChanges.length" class="field-hint">
            需核对 {{ session.disk.charterChanges.join("、") }}
          </p>
          <p v-if="session.disk.charterScope" class="field-hint">
            环境 {{ session.disk.charterScope.env }} · 角色 {{ session.disk.charterScope.roles.join("、") || "未配置" }}
            · 允许写入的用例 {{ session.disk.charterScope.writes.join("、") || "无明确授权" }}
          </p>
          <div
            v-if="expandCharter && session.disk.charterMarkdown"
            class="gate1-charter md-body"
            v-html="renderedCharter"
          ></div>

          <div class="gate1-actions">
            <input
              v-model="gate1Modifier"
              class="input"
              placeholder="修改意见，如补充学生端用例"
              aria-label="清单修改意见"
              :disabled="sending"
            />
            <button class="btn" type="button" :disabled="sending || !gate1Modifier.trim()" @click="reviseCharter">
              发送修改并重新预览
            </button>
          </div>
          <div class="gate1-actions">
            <input v-model.trim="reviewer" class="input" placeholder="审核人" aria-label="清单审核人" />
            <input v-model.trim="reviewNote" class="input" placeholder="确认理由" aria-label="清单确认理由" />
            <button
              type="button"
              class="btn btn-primary"
              :disabled="!canConfirm"
              @click="confirmGate1"
            >
              确认此版本并执行
            </button>
          </div>
        </section>

        <!-- Completed Report Ready Banner (Gate 2) -->
        <section
          v-if="session.disk.linkedRunId && session.disk.reportExists && !isRunning"
          class="panel gate2-card"
        >
          <div>
            <span class="badge accent">人工闸门 2 · 本轮报告已生成</span>
            <p style="margin: 6px 0 0; font-size: 13px">
              已生成 <code class="mono">{{ session.disk.reportFileName }}</code>，可以进入决策总览查看缺陷短卡片、覆盖矩阵、双视口视觉对比与清理 SQL。
            </p>
          </div>
          <button
            type="button"
            class="btn btn-primary"
            @click="emit('open-report', session.disk.linkedRunId!, session.disk.linkedRound || undefined)"
          >
            打开决策报告 →
          </button>
        </section>

        <!-- Timeline Feed -->
        <div class="timeline-list">
          <div
            v-for="item in session.items"
            :key="item.id"
            class="tl-item"
            :class="`tl-${item.type}`"
          >
            <!-- User Prompt / Follow-up -->
            <div v-if="item.type === 'userMessage'" class="tl-user-bubble">
              <div class="tl-label">你发送的指令</div>
              <pre class="tl-user-text">{{ item.text }}</pre>
            </div>

            <!-- Codex Assistant Message -->
            <div v-else-if="item.type === 'agentMessage'" class="panel tl-agent-card">
              <div class="tl-card-head">
                <span class="badge accent">Codex</span>
                <span v-if="item.status === 'inProgress'" class="field-hint">输出中...</span>
              </div>
              <div class="md-body" v-html="renderMd(item.text || '')"></div>
            </div>

            <!-- Command Execution -->
            <div v-else-if="item.type === 'commandExecution'" class="tl-cmd-card">
              <button
                type="button"
                class="tl-cmd-head"
                @click="toggleCmd(item.id)"
              >
                <span
                  class="badge mono"
                  :class="
                    item.status === 'failed'
                      ? 'fail'
                      : item.status === 'completed'
                        ? 'pass'
                        : 'accent'
                  "
                >
                  {{
                    item.status === "inProgress"
                      ? "运行中"
                      : item.exitCode != null
                        ? `exit ${item.exitCode}`
                        : "完成"
                  }}
                </span>
                <span class="mono tl-cmd-str" :title="item.command">{{ item.command }}</span>
                <span class="tl-cmd-toggle">{{ expandedCmds[item.id] ? "▲" : "▼" }}</span>
              </button>
              <pre
                v-if="expandedCmds[item.id] && item.output"
                class="code-block tl-cmd-out"
              >{{ item.output }}</pre>
            </div>

            <!-- MCP Tool Call -->
            <div v-else-if="item.type === 'mcpToolCall'" class="tl-pill-row mono">
              <span class="badge" :class="item.status === 'failed' ? 'fail' : 'accent'">
                MCP · {{ item.server }}/{{ item.tool }}
              </span>
              <span class="field-hint">
                {{ item.status === "inProgress" ? "调用中..." : item.status === "failed" ? "失败" : "完成" }}
              </span>
            </div>

            <!-- File Change -->
            <div v-else-if="item.type === 'fileChange'" class="tl-pill-row mono">
              <span class="badge">文件写入</span>
              <span class="field-hint">{{ (item.files || []).join("、") || "已更新文件" }}</span>
            </div>

            <!-- Reasoning Summary -->
            <div v-else-if="item.type === 'reasoning'" class="tl-reasoning">
              <span class="field-hint">思考摘要：{{ item.text }}</span>
            </div>

            <!-- System Note / Error -->
            <div
              v-else-if="item.type === 'systemNote'"
              class="tl-sys-note"
              :class="{ fail: item.status === 'failed' || item.status === 'declined' }"
            >
              {{ item.text }}
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Bottom Interactive Composer -->
    <footer class="live-composer">
      <div class="live-inner">
        <div v-if="session.stage === 'executing'" class="quick-replies">
          <button
            type="button"
            class="quick-chip"
            :disabled="sending"
            @click="sendQuick('我已在浏览器中完成登录，请验证登录态后继续执行剩余用例。')"
          >
            我已登录，继续测试
          </button>
          <button
            type="button"
            class="quick-chip"
            :disabled="sending"
            @click="sendQuick('请汇总目前已完成用例、生成本轮自测报告与清理 SQL，然后停在人工闸门 2。')"
          >
            汇总当前进度并出报告
          </button>
        </div>

        <div class="composer-row">
          <input
            v-model="followUpText"
            class="input"
            :placeholder="showGate1Card ? '补充信息只用于重新预览，不会确认清单' : '向当前 Codex 会话追加指令（回车或点击发送）...'"
            @keydown.enter.prevent="handleSendFollowUp"
          />
          <button
            type="button"
            class="btn btn-primary"
            :disabled="sending || !followUpText.trim()"
            @click="handleSendFollowUp"
          >
            {{ sending ? "发送中..." : "发送指令" }}
          </button>
        </div>
      </div>
    </footer>
  </div>
</template>

<script setup lang="ts">
import { marked } from "marked";
import { computed, nextTick, onUnmounted, ref, watch } from "vue";
import { api, type LiveCodexSession } from "../api";

const props = defineProps<{
  sessionId: string;
  initialSession: LiveCodexSession;
}>();

const emit = defineEmits<{
  updated: [session: LiveCodexSession];
  "open-report": [runId: string, round?: string];
  notify: [msg: string];
}>();

const session = ref<LiveCodexSession>(props.initialSession);
const feedEl = ref<HTMLElement | null>(null);
const expandedCmds = ref<Record<string, boolean>>({});
const expandCharter = ref(true);
const gate1Modifier = ref("");
const reviewer = ref("");
const reviewNote = ref("");
const followUpText = ref("");
const sending = ref(false);
const approving = ref(false);
const interrupting = ref(false);

let es: EventSource | null = null;

const stages = [
  { key: "preflight", label: "预检" },
  { key: "charter", label: "清单" },
  { key: "gate1", label: "人工闸门 1" },
  { key: "executing", label: "执行与取证" },
  { key: "reporting", label: "生成报告" },
  { key: "gate2", label: "人工闸门 2" },
] as const;

const currentStageIndex = computed(() =>
  Math.max(0, stages.findIndex((s) => s.key === session.value.stage)),
);

const isRunning = computed(
  () => session.value.status === "running" || session.value.status === "starting",
);

const statusLabel = computed(() => {
  const map: Record<LiveCodexSession["status"], string> = {
    starting: "启动中",
    running: "Codex 执行中",
    waiting_approval: "等待审批",
    waiting_gate1: "等待闸门 1 确认",
    waiting_user: "等待你的指令",
    completed: "本轮已完成",
    interrupted: "已中断",
    error: "执行异常",
  };
  return map[session.value.status];
});

const statusTone = computed(() => {
  const s = session.value.status;
  if (s === "completed") return "pass";
  if (s === "error" || s === "interrupted") return "fail";
  if (s === "waiting_approval" || s === "waiting_user") return "warn";
  return "accent";
});

const showGate1Card = computed(
  () =>
    session.value.disk.charterExists &&
    !session.value.disk.reportExists &&
    session.value.status === "waiting_gate1" &&
    session.value.stage === "gate1",
);

const canConfirm = computed(() => showGate1Card.value && !!session.value.disk.charterRevision &&
  !sending.value && !gate1Modifier.value.trim() && !followUpText.value.trim() &&
  !!reviewer.value && !!reviewNote.value);

watch(showGate1Card, (visible) => {
  if (visible && feedEl.value) feedEl.value.scrollTop = 0;
}, { flush: "post" });

watch(() => [session.value.sessionId, session.value.disk.charterRevision] as const,
  ([id, revision], [previousId, previousRevision]) => {
    if (id === previousId && revision === previousRevision) return;
    reviewer.value = reviewNote.value = "";
    expandCharter.value = true;
    if (id !== previousId) gate1Modifier.value = followUpText.value = "";
  });

const renderedCharter = computed(() => {
  if (!session.value.disk.charterMarkdown) return "";
  return marked.parse(session.value.disk.charterMarkdown, { async: false }) as string;
});

function renderMd(md: string): string {
  return marked.parse(md, { async: false }) as string;
}

function toggleCmd(id: string) {
  expandedCmds.value[id] = !expandedCmds.value[id];
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function scrollToBottomIfNear() {
  const el = feedEl.value;
  if (!el) return;
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 180;
  if (nearBottom) {
    void nextTick(() => {
      el.scrollTop = el.scrollHeight;
    });
  }
}

function connectSse(id: string) {
  if (es) {
    es.close();
    es = null;
  }
  es = new EventSource(api.codexEventsUrl(id));

  es.addEventListener("session", (ev) => {
    try {
      const updated = JSON.parse((ev as MessageEvent).data) as LiveCodexSession;
      session.value = updated;
      emit("updated", updated);
      scrollToBottomIfNear();
    } catch {
      // ignore
    }
  });

  es.addEventListener("delta", (ev) => {
    try {
      const payload = JSON.parse((ev as MessageEvent).data) as {
        itemId: string;
        kind: "agentMessage" | "commandOutput";
        delta: string;
      };
      const existing = session.value.items.find((x) => x.id === payload.itemId);
      if (payload.kind === "agentMessage") {
        if (existing) {
          existing.text = (existing.text ?? "") + payload.delta;
        } else {
          session.value.items.push({
            id: payload.itemId,
            type: "agentMessage",
            status: "inProgress",
            timestamp: new Date().toISOString(),
            text: payload.delta,
          });
        }
      } else if (payload.kind === "commandOutput" && existing) {
        existing.output = (existing.output ?? "") + payload.delta;
      }
      scrollToBottomIfNear();
    } catch {
      // ignore
    }
  });
}

watch(
  () => props.sessionId,
  (id) => {
    session.value = props.initialSession;
    connectSse(id);
  },
  { immediate: true },
);

onUnmounted(() => {
  if (es) {
    es.close();
    es = null;
  }
});

async function sendText(text: string) {
  if (sending.value) return false;
  sending.value = true;
  try {
    const res = await api.sendCodexMessage(session.value.sessionId, text);
    session.value = res.session;
    emit("updated", res.session);
    void nextTick(() => {
      if (feedEl.value) feedEl.value.scrollTop = showGate1Card.value ? 0 : feedEl.value.scrollHeight;
    });
    return true;
  } catch (err) {
    emit("notify", err instanceof Error ? err.message : String(err));
    return false;
  } finally {
    sending.value = false;
  }
}

async function reviseCharter() {
  const extra = gate1Modifier.value.trim();
  if (extra && await sendText(extra)) gate1Modifier.value = "";
}

async function confirmGate1() {
  const { sessionId, disk } = session.value;
  if (!canConfirm.value || !disk.linkedRunId || !disk.linkedRound || !disk.charterRevision) return;
  sending.value = true;
  try {
    const res = await api.confirmCodexCharter(sessionId, {
      runId: disk.linkedRunId, round: disk.linkedRound, revision: disk.charterRevision,
      by: reviewer.value, note: reviewNote.value,
    });
    if (sessionId === session.value.sessionId) session.value = res.session;
    emit("updated", res.session);
  } catch (err) {
    emit("notify", err instanceof Error ? err.message : String(err));
    const fresh = await api.getCodexSession(sessionId).catch(() => null);
    if (fresh && sessionId === session.value.sessionId) {
      session.value = fresh.session;
      emit("updated", fresh.session);
    }
  } finally {
    sending.value = false;
  }
}

async function handleSendFollowUp() {
  const txt = followUpText.value.trim();
  if (!txt) return;
  followUpText.value = "";
  await sendText(txt);
}

async function sendQuick(txt: string) {
  await sendText(txt);
}

async function handleApproval(
  rpcId: string | number,
  decision: "accept" | "acceptForSession" | "decline",
) {
  approving.value = true;
  try {
    const res = await api.respondCodexApproval(
      session.value.sessionId,
      rpcId,
      decision,
    );
    session.value = res.session;
    emit("updated", res.session);
  } catch (err) {
    emit("notify", err instanceof Error ? err.message : String(err));
  } finally {
    approving.value = false;
  }
}

async function handleInterrupt() {
  interrupting.value = true;
  try {
    const res = await api.interruptCodexSession(session.value.sessionId);
    session.value = res.session;
    emit("updated", res.session);
    emit("notify", "已中断当前 Codex 执行轮次");
  } catch (err) {
    emit("notify", err instanceof Error ? err.message : String(err));
  } finally {
    interrupting.value = false;
  }
}
</script>

<style scoped>
.live-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}

.live-inner {
  max-width: 1120px;
  width: 100%;
  margin: 0 auto;
}

.live-header {
  flex: 0 0 auto;
  background: var(--bg-surface);
  border-bottom: 1px solid var(--border);
  padding: 14px 24px 12px;
}

.live-head-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.live-title-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.live-title-line h1 {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
}

.live-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 4px;
  font-size: 12px;
  color: var(--ink-secondary);
}

.live-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.pulse-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
  animation: st-pulse 1.2s ease-in-out infinite;
}

@keyframes st-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}

.stage-stepper {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 6px;
  margin-top: 12px;
}

.stage-step {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  font-size: 12px;
  color: var(--ink-muted);
}

.stage-step.done {
  background: var(--pass-bg);
  border-color: var(--pass-border);
  color: var(--pass);
}

.stage-step.active {
  background: var(--accent-soft);
  border-color: #93c5fd;
  color: var(--accent);
  font-weight: 600;
}

.stage-num {
  font-size: 11px;
  opacity: 0.8;
}

.live-body {
  flex: 1;
  overflow-y: auto;
  padding: 16px 24px 24px;
}

.stack-gap {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.approval-card {
  padding: 14px 16px;
  border-left: 4px solid var(--warn);
  background: var(--warn-bg);
  border-color: var(--warn-border);
}

.approval-card.danger {
  border-left-color: var(--fail);
  background: var(--fail-bg);
  border-color: var(--fail-border);
}

.approval-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.approval-actions {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}

.gate1-card {
  padding: 14px 16px;
  border-left: 4px solid var(--accent);
  background: var(--accent-soft);
  border-color: #bfdbfe;
}

.gate1-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.gate1-charter {
  margin-top: 10px;
  padding: 12px 14px;
  max-height: 320px;
  overflow-y: auto;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
}

.gate1-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.gate1-actions .input {
  flex: 1 1 144px;
  min-width: 0;
}

.gate2-card {
  padding: 14px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  border-left: 4px solid var(--accent);
  background: var(--accent-soft);
}

.timeline-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.tl-user-bubble {
  padding: 10px 14px;
  border-radius: var(--radius-md);
  background: var(--accent-soft);
  border: 1px solid #bfdbfe;
}

.tl-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--accent);
  margin-bottom: 4px;
}

.tl-user-text {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: inherit;
  font-size: 13px;
  color: var(--ink-primary);
}

.tl-agent-card {
  padding: 12px 16px;
}

.tl-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.tl-cmd-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  overflow: hidden;
}

.tl-cmd-head {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border: none;
  background: transparent;
  cursor: pointer;
  text-align: left;
}

.tl-cmd-str {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  color: var(--ink-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tl-cmd-toggle {
  font-size: 11px;
  color: var(--ink-muted);
}

.tl-cmd-out {
  border-radius: 0;
  max-height: 220px;
  font-size: 11.5px;
}

.tl-pill-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  padding: 2px 4px;
}

.tl-reasoning {
  padding: 4px 8px;
  border-left: 2px solid var(--border-strong);
  font-size: 12px;
}

.tl-sys-note {
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  color: var(--ink-secondary);
  font-size: 12px;
}

.tl-sys-note.fail {
  background: var(--fail-bg);
  color: var(--fail);
}

.live-composer {
  flex: 0 0 auto;
  background: var(--bg-surface);
  border-top: 1px solid var(--border);
  padding: 10px 24px 12px;
}

.quick-replies {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 8px;
}

.quick-chip {
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: var(--bg-canvas);
  color: var(--ink-secondary);
  font-size: 12px;
  cursor: pointer;
}

.quick-chip:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}

.composer-row {
  display: flex;
  gap: 8px;
}
</style>
