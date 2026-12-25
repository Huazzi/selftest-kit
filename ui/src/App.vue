<template>
  <div class="app-shell">
    <header class="topbar">
      <div class="topbar-brand">
        <span class="brand-mark">ST</span>
        <span class="brand-name">selftest</span>
        <span class="brand-divider">/</span>
        <span class="brand-project">{{ workspace?.projectName || "加载中..." }}</span>
      </div>

      <nav class="topbar-tabs" aria-label="主导航">
        <button
          type="button"
          class="topbar-tab"
          :class="{ active: activeTab === 'reports' }"
          @click="activeTab = 'reports'"
        >
          报告与证据
        </button>
        <button
          type="button"
          class="topbar-tab"
          :class="{ active: activeTab === 'config' }"
          @click="activeTab = 'config'"
        >
          配置与体检
        </button>
      </nav>

      <div class="topbar-meta">
        <button
          v-if="workspace"
          type="button"
          class="workspace-link"
          :title="workspace.configPath"
          @click="activeTab = 'config'"
        >
          {{ workspace.configExists ? shortPath(workspace.configPath) : "待初始化配置" }}
        </button>
        <button
          type="button"
          class="btn btn-primary"
          @click="openNewRunModal"
        >
          + 新建自测
        </button>
      </div>
    </header>

    <main class="app-body">
      <ReportsPage
        v-if="activeTab === 'reports'"
        :launch-trigger="launchTrigger"
        @go-config="activeTab = 'config'"
        @notify="showToast"
      />
      <ConfigPage
        v-else
        @saved="onConfigSaved"
        @notify="showToast"
      />
    </main>

    <div v-if="toastMessage" class="toast" role="status" aria-live="polite">
      {{ toastMessage }}
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from "vue";
import { api, type WorkspaceInfo } from "./api";
import ConfigPage from "./pages/ConfigPage.vue";
import ReportsPage from "./pages/ReportsPage.vue";

const activeTab = ref<"reports" | "config">("reports");
const workspace = ref<WorkspaceInfo | null>(null);
const toastMessage = ref("");
const launchTrigger = ref(0);
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function showToast(msg: string) {
  toastMessage.value = msg;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastMessage.value = "";
  }, 2600);
}

function openNewRunModal() {
  activeTab.value = "reports";
  launchTrigger.value += 1;
}

function shortPath(fullPath: string): string {
  const parts = fullPath.split(/[/\\]/).filter(Boolean);
  if (parts.length <= 2) return fullPath;
  return parts.slice(-2).join("/");
}

async function refreshWorkspace() {
  try {
    workspace.value = await api.getWorkspace();
  } catch {
    // ignore
  }
}

async function onConfigSaved() {
  await refreshWorkspace();
  showToast("配置已保存到 selftest/config.yaml");
}

onMounted(refreshWorkspace);
</script>
