// backend — Tauri 命令与事件的前端桥
// 浏览器环境:默认设计评审模式(DemoApp);带 ?mock=1 时为模拟实况模式(LiveApp + 内存假后端,自测用)
import { invoke, Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { mockApi } from "./mock.js";

export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
export const mockMode =
  !inTauri && typeof window !== "undefined" && new URLSearchParams(window.location.search).has("mock");

/** 本地文件路径 → <audio> 可用的 URL(Tauri 走 asset 协议;mock 模式下路径本身就是 blob URL) */
export async function toMediaUrl(path) {
  if (!inTauri) return path;
  const { convertFileSrc } = await import("@tauri-apps/api/core");
  return convertFileSrc(path);
}

/** 外开链接(纠正证据等):Tauri 走 opener 插件,浏览器新标签页 */
export async function openExternal(url) {
  if (!inTauri) {
    window.open(url, "_blank", "noopener");
    return;
  }
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(url);
}

const realApi = {
  getLibrary: () => invoke("get_library"),
  getNote: (id) => invoke("get_note", { id }),
  getNoteMarkdown: (id) => invoke("get_note_markdown", { id }),
  getTranscript: (id) => invoke("get_transcript", { id }),
  addEpisode: (url) => invoke("add_episode", { url }),
  /** 本地录音入库(会议等):文件路径 + 标题 + 背景信息(议程/参会人,热词与纪要共用) */
  addFileEpisode: (path, title, context) => invoke("add_file_episode", { path, title, context }),
  /** 选中文件预检 {fileName, sizeBytes}:花钱动作前把要传什么讲清楚 */
  probeMediaFile: (path) => invoke("probe_media_file", { path }),
  retry: (id) => invoke("retry_episode", { id }),
  regenerate: (id) => invoke("regenerate_note", { id }),
  /** 重新转写:删缓存全量重跑,级联重新生成笔记 */
  regenerateTranscript: (id) => invoke("regenerate_transcript", { id }),
  deleteEpisode: (id) => invoke("delete_episode", { id }),
  /** 归档/取消归档(消费状态) */
  setRead: (id, read) => invoke("set_read", { id, read }),
  revealNote: (id) => invoke("reveal_note", { id }),
  getAudioPath: (id) => invoke("get_audio_path", { id }),
  downloadAudio: (id) => invoke("download_audio", { id }),
  /** 波形峰值缓存:首次解码后持久化,重启秒显真波形 */
  getPeaks: (id) => invoke("get_peaks", { id }),
  savePeaks: (id, peaks) => invoke("save_peaks", { id, peaks }),
  /** 已合成的朗读音频 {path, voice, segments};没有则 null */
  getTts: (id) => invoke("get_tts", { id }),
  generateTts: (id) => invoke("generate_tts", { id }),
  /** 划词纠正:查证可疑词,返回 {corrected, confidence, evidenceUrl, note} */
  researchTerm: (id, term, context) => invoke("research_term", { id, term, context }),
  /** 应用纠正:笔记+字幕全文替换并沉淀频道词表;返回笔记替换处数 */
  applyCorrection: (id, original, corrected, evidenceUrl, confidence) =>
    invoke("apply_correction", { id, original, corrected, evidenceUrl: evidenceUrl ?? null, confidence }),
  /** 单集纠正记录(下划线标记数据源) */
  getCorrections: (id) => invoke("get_corrections", { id }),
  /** 块级核查:AgentEvent 经 Channel 流式回调 onEvent;resolve 即整条跑完(reject = 出错/取消) */
  researchBlocks: (id, reqId, blocks, onEvent) => {
    const channel = new Channel();
    channel.onmessage = onEvent;
    return invoke("research_blocks", { id, reqId, blocks, channel });
  },
  /** 中止块级核查(关抽屉/切集时调) */
  cancelResearch: (reqId) => invoke("cancel_research", { reqId }),
  /** 单集问答:流式事件经 Channel 回调 onEvent;resolve = 整轮完成(reject = 出错/取消)
      cite = 划词追问的引用 {quote, blockText, ts, who},只发所在分块 + 该处转写片段;null = 发全文 */
  askEpisode: (id, question, history, cite, onEvent) => {
    const channel = new Channel();
    channel.onmessage = onEvent;
    return invoke("ask_episode", { id, question, history, cite: cite ?? null, channel });
  },
  /** 中止进行中的提问 */
  cancelAsk: (id) => invoke("cancel_ask", { id }),
  /** 问答记录 {rounds, current, estInputTokens} */
  getQa: (id) => invoke("get_qa", { id }),
  /** 显式导出(磁带架右键/阅读井抬头):结果经系统通知回执 */
  exportEpisode: (id) => invoke("export_episode", { id }),
  exportShow: (show) => invoke("export_show", { show }),
  /** 字幕导出:与笔记同目录同名的 .srt */
  exportTranscript: (id) => invoke("export_transcript", { id }),
  getSettings: () => invoke("get_settings"),
  setSettings: (settings) => invoke("set_settings", { settings }),
  setKeys: (asrKey, llmKey, tavilyKey) =>
    invoke("set_keys", { asrKey: asrKey ?? null, llmKey: llmKey ?? null, tavilyKey: tavilyKey ?? null }),
  /** 连接自检:各发一个最小真实请求,验证密钥/网关/协议/模型真的能用 */
  testAsrKey: () => invoke("test_asr_key"),
  testLlm: () => invoke("test_llm"),
  testTavily: () => invoke("test_tavily"),
  getSubscriptions: () => invoke("get_subscriptions"),
  addSubscription: (url) => invoke("add_subscription", { url }),
  removeSubscription: (pid) => invoke("remove_subscription", { pid }),
  /** 检查订阅更新(只读不花钱);返回待确认的新单集 [{pid, show, eid, title, pubDate, durationSec}] */
  checkSubscriptions: () => invoke("check_subscriptions"),
  /** 用户确认后同步:items = 本次提示的全部新单集(都推进基线),picked = 勾选要转写的 eid;返回排队数 */
  syncSubscriptionEpisodes: (items, picked) => invoke("sync_subscription_episodes", { items, picked }),
  /** 订阅管线进度;返回取消函数 */
  onProgress: (cb) => listen("pipeline-progress", (e) => cb(e.payload)),
  /** 订阅音频下载进度 {id, pct} */
  onAudioProgress: (cb) => listen("audio-progress", (e) => cb(e.payload)),
  /** 订阅表或自动入库有变化 */
  onSubscriptionsChanged: (cb) => listen("subscriptions-changed", () => cb()),
  /** 后台轮询发现新单集,待用户确认 [PendingEpisode] */
  onSubscriptionUpdates: (cb) => listen("subscription-updates", (e) => cb(e.payload)),
  /** 朗读合成进度 {id, status, done, total, detail} */
  onTtsProgress: (cb) => listen("tts-progress", (e) => cb(e.payload)),
};

export const api = mockMode ? mockApi : realApi;

/** 后端状态 → 组件四态 */
export function uiStatus(status) {
  if (status === "ready") return "ready";
  if (status === "error") return "error";
  if (status === "queued") return "off";
  return "processing"; // resolving | transcribing | summarizing
}

export function uiStatusLabel(status) {
  return {
    queued: "排队中",
    resolving: "解析中",
    transcribing: "转写中",
    summarizing: "生成笔记",
    ready: "就绪",
    error: "出错",
  }[status] ?? status;
}

/** 管线阶段 key → 中文显示名(事件协议 key 保持英文) */
export const STAGE_ZH = {
  KEY: "密钥",
  RESOLVE: "解析",
  TRANSCRIBE: "转写",
  SUMMARIZE: "生成笔记",
  READY: "完成",
};
