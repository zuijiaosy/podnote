// mock — 浏览器模拟实况模式(?mock=1):内存假后端,不花钱不碰真数据,
// 供 LiveApp 全流程交互自测(添加五灯 / 收件箱归档 / 订阅 / 朗读渐进播放)。
// 与 backend.js 的 api 形状一一对应;事件走内存总线,音频用生成的静音 WAV。
import ep125 from "../fixtures/ep125.json";
import ep143 from "../fixtures/ep143.json";
import researchEvents from "../fixtures/research-events.json";
import { replayEvents } from "./research.js";

// ===== 事件总线(模拟 tauri listen) =====
const listeners = {};
function on(event, cb) {
  (listeners[event] ??= new Set()).add(cb);
  return Promise.resolve(() => listeners[event]?.delete(cb));
}
function emit(event, payload) {
  listeners[event]?.forEach((cb) => cb(payload));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ===== WAV 生成(24kHz 单声道 16bit):静音款朗读用;带波形款充当"播客原声",
// 让 extractPeaks 真解码出起伏峰值,自测波形生长动效 =====
function wavUrl(seconds, sample = null) {
  const sr = 24000;
  const n = Math.round(sr * seconds);
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (off, s) => [...s].forEach((c, i) => v.setUint8(off + i, c.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVE");
  w(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, "data"); v.setUint32(40, n * 2, true);
  if (sample) {
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(sample(i / sr) * 32767), true);
  }
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}
const silentWavUrl = (seconds) => wavUrl(seconds);
/** 低音量语音状拟真波形:多个包络叠加,峰值起伏明显 */
const speechWavUrl = (seconds) =>
  wavUrl(seconds, (t) =>
    0.12 * Math.sin(2 * Math.PI * 180 * t)
      * (0.35 + 0.65 * Math.abs(Math.sin(t * 1.7) * Math.sin(t * 0.43 + 1))));

// ===== 内存状态 =====
let settings = {
  asrHost: "https://mock.example", llmBaseUrl: "https://mock.example/v1",
  llmApi: "openai-responses",
  llmModel: "grok-4.5", notesDir: null, subAuto: true, ttsVoice: "Cherry", ttsRate: 1.5,
  exportWikilinks: false,
  asrKeySet: true, llmKeySet: true, tavilyKeySet: true,
  asrKeyHint: "k3f8", llmKeyHint: "9zq2", tavilyKeyHint: "x7m4",
};
const notes = {
  m1: ep125,
  m2: ep143,
  m4: { ...ep125, meta: { ...ep125.meta, title: "EP124 为什么 Agent 时代,CLI 反而成了最优解" } },
  m5: { ...ep143, meta: { ...ep143.meta, title: "Ada Voss on the Future of Compute" } },
  m6: ep125, m7: ep125, m8: ep125,
};
let records = [
  { id: "m1", url: ep125.meta.url, show: ep125.meta.podcast, title: ep125.meta.title, date: "07-09", durationSec: ep125.meta.durationSec, status: "ready", readAt: null },
  { id: "m2", url: ep143.meta.url, show: ep143.meta.podcast, title: ep143.meta.title, date: "07-06", durationSec: ep143.meta.durationSec, status: "ready", readAt: null },
  { id: "m3", url: "https://mock/e/m3", show: "像素山谷", title: "芯片战争下半场:先进封装", date: "06-28", durationSec: 3922, status: "error", errStage: "RESOLVE", errMessage: "没解析出音频地址(模拟错误)", readAt: null },
  { id: "m4", url: "https://mock/e/m4", show: "代码电台", title: "EP41 为什么 Agent 时代,CLI 反而成了最优解", date: "06-20", durationSec: 4100, status: "ready", readAt: 1751500000 },
  // m5:长英文频道名 — 自测频道条单行截断;m6-m8:凑满 7 个频道自测「+N」折叠(归档态,不占未读收件箱)
  { id: "m5", url: "https://mock/e/m5", show: "Signal & Noise: Artificial Intelligence | Technology | Startups", title: "Ada Voss on the Future of Compute", date: "07-11", durationSec: 2860, status: "ready", readAt: null },
  { id: "m6", url: "https://mock/e/m6", show: "The Long Compute Podcast", title: "Nora Feld: Protein Models and AGI", date: "06-15", durationSec: 7200, status: "ready", readAt: 1751000000 },
  { id: "m7", url: "https://mock/e/m7", show: "栈溢出电台", title: "Vol.88 编译器的浪漫", date: "06-10", durationSec: 5400, status: "ready", readAt: 1750900000 },
  { id: "m8", url: "https://mock/e/m8", show: "回本为止", title: "第 92 期:咖啡的生意经", date: "06-05", durationSec: 4800, status: "ready", readAt: 1750800000 },
];
let subs = [
  { pid: "mock-pid-1", title: "代码电台", lastPub: "2026-06-09T14:02:10.100Z" },
  { pid: "mock-pid-2", title: "深水区访谈", lastPub: "2026-07-06T10:00:00.000Z" },
];
// 订阅更新:检查只返回待确认的新单集;确认/忽略过的不再出现(对应真后端推进基线)
let pendingSeen = new Set();
const MOCK_FEED = [
  { pid: "mock-pid-1", show: "代码电台", eid: "mock-sub-43", title: "EP43 模拟新单集(订阅发现)", pubDate: "2026-07-10T08:00:00.000Z", durationSec: 3600 },
  { pid: "mock-pid-2", show: "深水区访谈", eid: "mock-sub-88", title: "第 88 期:模拟一集你可能不想听的", pubDate: "2026-07-11T08:00:00.000Z", durationSec: 5100 },
];
const mockPending = () => MOCK_FEED.filter((e) =>
  subs.some((s) => s.pid === e.pid) && !pendingSeen.has(e.eid) && !records.some((r) => r.id === e.eid));
// 问答:当前内容版本 + 预置一轮旧版记录(transcriptHash 不同 → 自测"内容已更新"分隔线)
const QA_REV = { transcriptHash: "mock-t2", noteHash: "mock-n2", promptVersion: "qa-1", model: "grok-4.5", protocol: "openai-responses" };
const qaStore = {
  m1: [{
    q: "主播对独立开发的钱怎么看?",
    a: "先把生存线的钱存够,再用最短周期发布验证失败 [04:19],不要靠熬。",
    refs: [{ ts: "04:19", sec: 259 }],
    usage: { inputTokens: 41210, outputTokens: 402, cacheReadTokens: null, cacheWriteTokens: null },
    revision: { ...QA_REV, transcriptHash: "mock-t1", noteHash: "mock-n1" },
    createdAt: 1752300000,
  }],
};
const qaAbort = {};
const ttsStore = {}; // id -> {complete, segments:[{seq,key,path}]}
const correctionsStore = {}; // id -> [{original, corrected, evidenceUrl, confidence, ts}]
const peaksStore = {}; // id -> number[](波形峰值缓存,对应真后端的 peaks/<id>.json)
let seq = 100; // 从 100 起,避开预置的 mock-pid-1/2 造成 key 重复

function pipeEmit(id, stage, status, detail = "") {
  emit("pipeline-progress", { id, stage, status, detail });
}

/** 模拟完整管线:五灯按真实节奏走,最后挂上 ep143 的分章笔记 */
async function simulatePipeline(id) {
  const upd = (patch) => { records = records.map((r) => (r.id === id ? { ...r, ...patch } : r)); };
  upd({ status: "resolving" });
  pipeEmit(id, "RESOLVE", "processing");
  await sleep(700);
  upd({ show: "模拟节目", title: "模拟单集:管线全流程演练", date: "07-10", durationSec: ep143.meta.durationSec });
  pipeEmit(id, "RESOLVE", "ready", "模拟单集");
  upd({ status: "transcribing" });
  for (let s = 0; s <= 2; s++) {
    pipeEmit(id, "TRANSCRIBE", "processing", `00:0${s * 2}`);
    await sleep(600);
  }
  pipeEmit(id, "TRANSCRIBE", "ready", "00:06");
  upd({ status: "summarizing" });
  // 长播客走分章生成:识别说话人 → 逐章并发 → 汇总,读数与 Rust summarize_chaptered 同形
  pipeEmit(id, "SUMMARIZE", "processing", "识别说话人 · 共 4 章");
  await sleep(500);
  for (let k = 0; k <= 4; k++) {
    pipeEmit(id, "SUMMARIZE", "processing", `第 ${k}/4 章 · ${k * 1800} 字`);
    await sleep(350);
  }
  pipeEmit(id, "SUMMARIZE", "processing", "汇总全期 · 4 章");
  await sleep(400);
  pipeEmit(id, "SUMMARIZE", "ready");
  notes[id] = { ...structuredClone(ep143), meta: { ...ep143.meta, title: "模拟单集:管线全流程演练" } };
  upd({ status: "ready" });
  pipeEmit(id, "READY", "ready");
}

/** 模拟本地录音管线:入库 → 上传 → 转写 → 会议纪要(带 decisions/actions,自测新区块) */
async function simulateFilePipeline(id, title) {
  const upd = (patch) => { records = records.map((r) => (r.id === id ? { ...r, ...patch } : r)); };
  upd({ status: "resolving" });
  pipeEmit(id, "RESOLVE", "processing");
  await sleep(500);
  pipeEmit(id, "RESOLVE", "ready", title);
  upd({ status: "transcribing" });
  pipeEmit(id, "TRANSCRIBE", "processing", "上传音频");
  await sleep(900);
  for (let s = 1; s <= 2; s++) {
    pipeEmit(id, "TRANSCRIBE", "processing", `00:0${s * 2}`);
    await sleep(600);
  }
  pipeEmit(id, "TRANSCRIBE", "ready", "00:06");
  upd({ status: "summarizing", durationSec: 3125 });
  pipeEmit(id, "SUMMARIZE", "processing", "800 字");
  await sleep(900);
  pipeEmit(id, "SUMMARIZE", "ready");
  notes[id] = {
    meta: { url: `/mock/${title}.m4a`, podcast: "会议", title, durationSec: 3125 },
    note: {
      // 深拷贝:m1/m6-m8 直接引用 ep125,浅拷贝会让纠错原地改动污染其他记录
      ...structuredClone(ep125.note),
      tldr: "定了下周三发 0.2 版:张三打包、李四回归,预算议题下次再议。",
      decisions: ["0.2 版下周三(07-22)发布,走灰度", "转写服务续用百炼,暂不比价"],
      actions: [
        { who: "张三", what: "打包 0.2 版并提交公证", due: "下周三" },
        { who: "李四", what: "跑完全量回归测试", due: null },
        { who: "发言人3", what: "整理预算草案发群里", due: "本周五" },
      ],
      questions: ["预算上限没有结论,等财务口径", "Windows 签名证书要不要今年买"],
    },
  };
  upd({ status: "ready" });
  pipeEmit(id, "READY", "ready");
}

/** 重试/重生成走回对应来源的管线:会议记录重跑不能被换成播客笔记 */
function rerunPipeline(id) {
  const r = records.find((x) => x.id === id);
  if (r?.source === "file") simulateFilePipeline(id, r.title);
  else simulatePipeline(id);
}

export const mockApi = {
  getLibrary: async () => records,
  getNote: async (id) => notes[id] ?? null,
  getNoteMarkdown: async (id) => (notes[id] ? `# ${notes[id].meta.title}\n\n${notes[id].note.tldr}` : null),
  getTranscript: async (id) =>
    notes[id]?.note?.points?.map((p, i) => ({ t: i * 30, end: i * 30 + 28, spk: `S${(i % 3) + 1}`, text: p.body })) ?? null,
  addEpisode: async (url) => {
    if (!/xiaoyuzhoufm\.com\/episode\//.test(url) && !/^https:\/\/mock/.test(url)) {
      throw "这不是有效的小宇宙单集链接";
    }
    const id = `mock-${++seq}`;
    const rec = { id, url, show: "", title: url, date: "", durationSec: 0, source: "podcast", status: "queued", readAt: null };
    records = [rec, ...records];
    simulatePipeline(id);
    return rec;
  },
  addFileEpisode: async (path, title, _context) => {
    const name = String(path).split("/").pop() ?? "录音";
    const t = (title ?? "").trim() || name.replace(/\.[^.]+$/, "");
    const id = `mock-f${++seq}`;
    const rec = { id, url: path, show: "会议", title: t, date: "07-17", durationSec: 0, source: "file", status: "queued", readAt: null };
    records = [rec, ...records];
    simulateFilePipeline(id, t);
    return rec;
  },
  probeMediaFile: async (path) => {
    if (!/\.(m4a|mp3|wav|aac|flac|ogg|opus|amr|wma)$/i.test(path)) {
      throw "不支持的音频格式(支持 m4a / mp3 / wav / aac / flac / ogg / opus / amr / wma)";
    }
    return { fileName: String(path).split("/").pop(), sizeBytes: 48_500_000 };
  },
  retry: async (id) => { rerunPipeline(id); },
  regenerate: async (id) => { delete ttsStore[id]; rerunPipeline(id); },
  regenerateTranscript: async (id) => { delete ttsStore[id]; rerunPipeline(id); },
  deleteEpisode: async (id) => { records = records.filter((r) => r.id !== id); },
  setRead: async (id, read) => {
    records = records.map((r) => (r.id === id ? { ...r, readAt: read ? 1752000000 : null } : r));
  },
  revealNote: async () => {},
  getAudioPath: async () => null,
  downloadAudio: async (id) => {
    for (let pct = 20; pct <= 100; pct += 20) {
      emit("audio-progress", { id, pct });
      await sleep(150);
    }
    return speechWavUrl(30); // 30 秒拟真波形充当"播客原声"
  },
  getPeaks: async (id) => peaksStore[id] ?? null,
  savePeaks: async (id, peaks) => { peaksStore[id] = peaks; },
  getSettings: async () => settings,
  setSettings: async (s) => { settings = { ...settings, ...s }; },
  setKeys: async (asrKey, llmKey, tavilyKey) => {
    const apply = (k, set, hint) => {
      if (k == null) return;
      settings = { ...settings, [set]: !!k, [hint]: k.slice(-4) };
    };
    apply(asrKey, "asrKeySet", "asrKeyHint");
    apply(llmKey, "llmKeySet", "llmKeyHint");
    apply(tavilyKey, "tavilyKeySet", "tavilyKeyHint");
  },
  // 连接自检:模拟网络往返;缺配置时以字符串 reject(与 Tauri 命令的错误形状一致)
  testAsrKey: async () => {
    await sleep(700);
    if (!settings.asrKeySet) throw "还没填百炼 API Key";
  },
  testLlm: async () => {
    await sleep(1100);
    if (!settings.llmKeySet) throw "缺少 LLM API Key";
    if (!settings.llmBaseUrl) throw "还没填 LLM 网关地址";
    if (!settings.llmModel) throw "还没填笔记模型";
  },
  testTavily: async () => {
    await sleep(700);
    if (!settings.tavilyKeySet) throw "还没填 Tavily API Key";
  },
  getSubscriptions: async () => subs,
  addSubscription: async (url) => {
    if (!/xiaoyuzhoufm\.com\/(podcast|episode)\//.test(url)) throw "请粘贴小宇宙节目页或单集页链接";
    const sub = { pid: `mock-pid-${++seq}`, title: `模拟订阅 ${seq}`, lastPub: "2026-07-10T00:00:00.000Z" };
    subs = [...subs, sub];
    emit("subscriptions-changed", null);
    return sub;
  },
  removeSubscription: async (pid) => {
    subs = subs.filter((s) => s.pid !== pid);
    emit("subscriptions-changed", null);
  },
  checkSubscriptions: async () => {
    await sleep(800);
    return mockPending();
  },
  syncSubscriptionEpisodes: async (items, picked) => {
    pendingSeen = new Set([...pendingSeen, ...items.map((e) => e.eid)]);
    const chosen = items.filter((e) => picked.includes(e.eid) && !records.some((r) => r.id === e.eid));
    records = [
      ...chosen.map((e) => ({
        id: e.eid, url: `https://mock/e/${e.eid}`, show: e.show, title: e.title,
        date: e.pubDate.slice(5, 10), durationSec: e.durationSec, status: "queued", readAt: null,
      })),
      ...records,
    ];
    emit("subscriptions-changed", null);
    chosen.forEach((e) => simulatePipeline(e.eid));
    return chosen.length;
  },
  // ===== 单集问答:canned 流式回答;预置一轮旧 revision 记录,自测"内容已更新"分隔线 =====
  askEpisode: async (id, question, history, cite, onEvent) => {
    // 引用存在时回显它,自测"只发这一段"的链路确实把引用传到了后端
    const head = cite
      ? `就你引用的「${cite.quote.slice(0, 20)}${cite.quote.length > 20 ? "…" : ""}」这段(${cite.ts || "无时间戳"})来说:`
      : "节目里对这个问题有直接讨论:";
    const text = `${head}\n- **先存钱再验证**:主播认为先把生存的钱存够,再用最短周期发布验证失败 [04:19]\n- **判断力比执行稀缺**:AI 时代写代码不再稀缺,稀缺的是判断方案与边界的能力 [24:00]\n(mock 回答,带入历史 ${history.length} 轮${cite ? "、只发了引用的这一段" : "、发了全文"})`;
    qaAbort[id] = false;
    for (let i = 0; i < text.length; i += 3) {
      if (qaAbort[id]) throw "已取消";
      onEvent({ type: "delta", text: text.slice(i, i + 3) });
      await sleep(16);
    }
    const round = {
      q: question, a: text,
      refs: [{ ts: "04:19", sec: 259 }, { ts: "24:00", sec: 1443 }],
      usage: cite
        ? { inputTokens: 1860, outputTokens: 816, cacheReadTokens: 0, cacheWriteTokens: null }
        : { inputTokens: 42180, outputTokens: 816, cacheReadTokens: 37940, cacheWriteTokens: null },
      cite: cite ?? null,
      revision: { ...QA_REV },
      createdAt: Math.floor(Date.now() / 1000),
    };
    (qaStore[id] ??= []).push(round);
    onEvent({ type: "done", round });
  },
  cancelAsk: async (id) => { qaAbort[id] = true; },
  exportEpisode: async (id) => {
    if (!settings.notesDir) throw "先在设置里选择「笔记导出目录」";
    const r = records.find((x) => x.id === id);
    return `已导出: ${r?.title?.slice(0, 12) ?? id}.md`;
  },
  exportShow: async (show) => {
    if (!settings.notesDir) throw "先在设置里选择「笔记导出目录」";
    const n = records.filter((r) => r.show === show && r.status === "ready").length;
    return `已导出 ${n} 集`;
  },
  exportTranscript: async (id) => {
    if (!settings.notesDir) throw "先在设置里选择「笔记导出目录」";
    const r = records.find((x) => x.id === id);
    return `已导出字幕: ${r?.title?.slice(0, 12) ?? id}.srt`;
  },
  getQa: async (id) => ({
    // 拷贝返回:真后端过 IPC 必然是副本,mock 不许把内存数组按引用泄出去
    rounds: [...(qaStore[id] ?? [])],
    current: { ...QA_REV },
    estInputTokens: 21400,
  }),
  /** 划词纠正查证:canned verdict — 含 "墨盒"/"动利" 返回已证实,其余返回推测 */
  researchTerm: async (_id, term) => {
    await sleep(1200);
    if (term.includes("动利")) {
      return { corrected: term.replace(/动利/g, "动力"), confidence: "confirmed", evidenceUrl: "https://example.com/origindrive", note: "官网写法为「原点动力」" };
    }
    if (term.includes("墨盒")) {
      return { corrected: term.replace(/墨盒/g, "墨匣"), confidence: "confirmed", evidenceUrl: "https://example.com/mobox", note: "产品页写法为「墨匣」" };
    }
    if (term.length <= 2) return { corrected: null, confidence: "speculative", evidenceUrl: null, note: "没有找到更可信的写法" };
    return { corrected: `${term}(修)`, confidence: "speculative", evidenceUrl: null, note: "证据不足,仅为推测(mock)" };
  },
  applyCorrection: async (id, original, corrected, evidenceUrl, confidence) => {
    const note = notes[id]?.note;
    if (!note) throw "笔记还没生成";
    let n = 0;
    const rep = (s) => {
      const parts = String(s).split(original);
      n += parts.length - 1;
      return parts.join(corrected);
    };
    note.tldr = rep(note.tldr);
    note.points.forEach((p) => { p.h = rep(p.h); p.body = rep(p.body); });
    note.quotes.forEach((q) => { q.text = rep(q.text); });
    note.resources.forEach((r) => { r.name = rep(r.name); r.note = rep(r.note); });
    note.questions = note.questions.map(rep);
    if (note.decisions) note.decisions = note.decisions.map(rep);
    note.actions?.forEach((a) => { a.who = rep(a.who); a.what = rep(a.what); });
    (correctionsStore[id] ??= []).push({ original, corrected, evidenceUrl: evidenceUrl ?? null, confidence, ts: Math.floor(Date.now() / 1000) });
    delete ttsStore[id]; // 笔记变了,旧朗读作废
    return n;
  },
  getCorrections: async (id) => correctionsStore[id] ?? [],
  /** 块级核查:回放录制好的事件序列(fixtures/research-events.json),不花钱自测抽屉全过程 */
  researchBlocks: async (_id, _reqId, _blocks, onEvent) => {
    await replayEvents(researchEvents, onEvent);
  },
  cancelResearch: async () => {},
  getTts: async (id) => ttsStore[id] ?? null,
  generateTts: async (id) => {
    const note = notes[id]?.note;
    if (!note) throw "笔记还没生成";
    const keys = [
      ...(note.tldr ? ["tldr"] : []),
      ...(note.points ?? []).map((_, i) => `point-${i}`),
      ...(note.quotes ?? []).map((_, i) => `quote-${i}`),
    ];
    const total = keys.length;
    ttsStore[id] = { complete: false, segments: keys.map((key, i) => ({ seq: i, key, path: null })) };
    (async () => {
      for (let i = 0; i < total; i++) {
        emit("tts-progress", { id, status: "processing", done: i, total });
        await sleep(700); // 模拟每段合成耗时
        const path = silentWavUrl(2.5);
        ttsStore[id].segments[i] = { seq: i, key: keys[i], path };
        emit("tts-progress", { id, status: "segment", seq: i, key: keys[i], total, path });
      }
      ttsStore[id].complete = true;
      emit("tts-progress", { id, status: "ready", done: total, total });
    })();
  },
  onProgress: (cb) => on("pipeline-progress", cb),
  onAudioProgress: (cb) => on("audio-progress", cb),
  onSubscriptionsChanged: (cb) => on("subscriptions-changed", cb),
  onSubscriptionUpdates: (cb) => {
    const un = on("subscription-updates", cb);
    // 模拟启动后台轮询:稍后推一批待确认的新单集
    setTimeout(() => { const p = mockPending(); if (p.length) emit("subscription-updates", p); }, 1500);
    return un;
  },
  onTtsProgress: (cb) => on("tts-progress", cb),
};
