// 右侧主视图:LCD 机读屏抬头 + 阅读井(笔记/字幕双 tab) + 播放器(磁带机走带台/玻璃悬浮胶囊)
// 宪法 v4「双皮肤仪器」;who 归属为宪法 v2 修正新增
// 划词纠正:选中可疑词 → 浮层核实(LLM+搜索) → 确认替换全文;纠正过的词虚线下划线可溯源
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { Button, Checkbox, Input, Segmented } from "../components/core.jsx";
import { StatusLabel, IndicatorLight, Timestamp, Waveform } from "../components/instrument.jsx";
import { Transcript } from "./Transcript.jsx";
import { ResearchDrawer } from "./ResearchDrawer.jsx";
import { QaDrawer } from "./QaDrawer.jsx";
import { fmt } from "../lib/format.js";
import { openExternal } from "../lib/backend.js";
import { startSession, reduceEvent } from "../lib/research.js";

/** 搜索命中词反色标记(大小写不敏感);query 传入前已 trim + lowercase */
function markQuery(text, query) {
  if (!query) return [text];
  const low = text.toLowerCase();
  const out = [];
  let from = 0;
  let idx;
  while ((idx = low.indexOf(query, from)) >= 0) {
    if (idx > from) out.push(text.slice(from, idx));
    out.push({ hit: text.slice(idx, idx + query.length) });
    from = idx + query.length;
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

const hitStyle = {
  background: "var(--txt)", color: "var(--bg-app)",
  borderRadius: 2, padding: "0 1px",
};

/** 纠正过的词加虚线下划线,悬停显示原词与依据;锚定正词(重生成后 LLM 直出正词,标记依然命中)
    query 非空时再叠一层搜索命中反色标记 */
function Marked({ text, corrections, query }) {
  if (!text) return text;
  const items = [...(corrections ?? [])]
    .filter((c) => c.corrected)
    .sort((a, b) => b.corrected.length - a.corrected.length); // 长词优先,防短词切碎长词
  let parts = [String(text)];
  for (const c of items) {
    parts = parts.flatMap((p) => {
      if (typeof p !== "string" || !p.includes(c.corrected)) return [p];
      const out = [];
      p.split(c.corrected).forEach((seg, i) => {
        if (i > 0) out.push({ word: c.corrected, c });
        if (seg) out.push(seg);
      });
      return out;
    });
  }
  if (query) {
    parts = parts.flatMap((p) => (typeof p === "string" ? markQuery(p, query) : [p]));
  }
  return (
    <>
      {parts.map((p, i) =>
        typeof p === "string" ? (
          p
        ) : p.hit != null ? (
          <span key={i} style={hitStyle}>{p.hit}</span>
        ) : (
          <span
            key={i}
            title={`原词: ${p.c.original}${p.c.evidenceUrl ? `\n证据: ${p.c.evidenceUrl}` : ""}${p.c.confidence === "speculative" ? "\n(推测)" : ""}`}
            style={{ borderBottom: "1px dashed var(--scale)", cursor: "help" }}
          >
            {p.word}
          </span>
        )
      )}
    </>
  );
}

/** 块 id(DOM 上的 data-block)→ {text, who, ts};块级核查与划词追问共用同一份提取 */
function blockData(note, id) {
  if (!note || !id) return null;
  if (id === "tldr") return { text: note.tldr ?? "", who: "", ts: "" };
  const m = id.match(/^(point|quote|res)-(\d+)$/);
  if (!m) return null;
  const i = Number(m[2]);
  // sec 只给引用卡片的时间戳回跳用;块级核查的 BlockInput 不认这个字段,多带无害
  if (m[1] === "point") {
    const p = note.points[i];
    return p && { text: `${p.h}。${p.q ? `(问:${p.q})` : ""}${p.body}`, who: p.who ?? "", ts: p.ts ?? "", sec: p.t };
  }
  if (m[1] === "quote") {
    const q = note.quotes[i];
    return q && { text: q.text, who: q.who ?? "", ts: q.ts ?? "", sec: q.t };
  }
  const r = note.resources[i];
  return r && { text: [r.name, r.note].filter(Boolean).join(":"), who: "", ts: "" };
}

/** 菜单项里的选中文本:超长截断,菜单不许被一整段撑爆 */
const brief = (t, n = 16) => (t.length > n ? `${t.slice(0, n)}…` : t);

/** 右键菜单:划词模式(核实选中词/追问/继续多选) | 块模式(核查选中分块/取消多选) */
function ContextMenu({ menu, onVerify, onAsk, onVerifyBlocks, onClearPicks, onClose }) {
  const item = (label, { disabled, onClick } = {}) => (
    <button
      onClick={disabled ? undefined : onClick}
      style={{
        fontFamily: "var(--font-sans)", fontSize: "var(--text-sm)",
        color: disabled ? "var(--scale)" : "var(--ink)",
        background: "transparent", border: "none", borderRadius: "var(--radius-sm)",
        padding: "8px 12px", textAlign: "left", cursor: disabled ? "default" : "pointer",
        whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 280,
      }}
      onMouseEnter={(e) => { if (!disabled) e.currentTarget.style.background = "var(--fill-hover)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
    >{label}</button>
  );
  return (
    <div
      onMouseDown={(e) => e.stopPropagation()}
      onMouseUp={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      style={{
        position: "absolute", top: menu.top, left: menu.left, zIndex: 3, minWidth: 160,
        background: "var(--paper)", border: "1px solid var(--line-faint)",
        boxShadow: "var(--shadow-pop)",
        borderRadius: "var(--radius)", padding: 4, boxSizing: "border-box",
        display: "flex", flexDirection: "column",
        animation: "pn-pop var(--dur) var(--ease) both",
      }}
    >
      {menu.block ? (
        <>
          {item(menu.count > 1 ? `核查选中的 ${menu.count} 个分块` : "核查该分块", { onClick: onVerifyBlocks })}
          {item("取消多选", { onClick: onClearPicks })}
        </>
      ) : (
        <>
          {item(
            menu.tooLong ? "选中内容太长,核实不了"
              : menu.term ? `核实「${brief(menu.term)}」`
              : "先选中要核实的词",
            { disabled: !menu.term || menu.tooLong, onClick: onVerify }
          )}
          {onAsk && menu.term && item(`追问「${brief(menu.term)}」`, { onClick: onAsk })}
          {item("继续多选", { onClick: onClose })}
        </>
      )}
    </div>
  );
}

/** 划词浮层:查证中(loading)→ 结论(done)→ 已替换(applied);error 可重试 */
function CorrectionPopover({ sel, phase, verdict, err, applyMsg, onResearch, onApply, onClose }) {
  const mono = {
    fontFamily: "var(--font-mono)", fontSize: "var(--text-sm)",
    letterSpacing: "var(--tracking-machine)", color: "var(--ink)",
  };
  const hint = { fontFamily: "var(--font-sans)", fontSize: "var(--text-sm)", color: "var(--scale)", lineHeight: 1.6 };
  const speculative = verdict?.confidence !== "confirmed";
  return (
    <div
      onMouseDown={(e) => e.stopPropagation()}
      onMouseUp={(e) => e.stopPropagation()}
      style={{
        position: "absolute", top: sel.top, left: sel.left, width: 320, zIndex: 3,
        background: "var(--paper)", border: "1px solid var(--line-faint)",
        boxShadow: "var(--shadow-pop)",
        borderRadius: "var(--radius)", padding: "12px 16px", boxSizing: "border-box",
        display: "flex", flexDirection: "column", gap: 8,
        animation: "pn-pop var(--dur) var(--ease) both",
      }}
    >
      {phase === "loading" && (
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <IndicatorLight status="processing" label="查证中…" />
          <span style={{ flex: 1 }} />
          <Button variant="ghost" size="sm" onClick={onClose}>取消</Button>
        </div>
      )}
      {phase === "done" && verdict?.corrected && (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <span style={{ ...mono, textDecoration: "line-through", color: "var(--scale)" }}>{sel.term}</span>
            <span style={{ ...mono, color: "var(--scale)" }}>→</span>
            <span style={{ ...mono, fontWeight: "var(--weight-medium)" }}>{verdict.corrected}</span>
            <span style={{ flex: 1 }} />
            <StatusLabel tone={speculative ? "dim" : "ready"}>
              {speculative ? "推测" : "已证实"}
            </StatusLabel>
          </div>
          {verdict.note && <div style={hint}>{verdict.note}{speculative ? " · 请自行判断" : ""}</div>}
          {verdict.evidenceUrl && (
            <button
              onClick={() => openExternal(verdict.evidenceUrl)}
              style={{
                ...hint, background: "transparent", border: "none", padding: 0,
                textAlign: "left", cursor: "pointer", textDecoration: "underline",
                overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
              }}
              title={verdict.evidenceUrl}
            >{verdict.evidenceUrl}</button>
          )}
          <div style={{ display: "flex", alignItems: "center", gap: 8, justifyContent: "flex-end" }}>
            <Button variant="secondary" size="sm" onClick={onApply}>
              {speculative ? "仍要替换" : "替换全文"}
            </Button>
            <Button variant="ghost" size="sm" onClick={onClose}>取消</Button>
          </div>
        </>
      )}
      {phase === "done" && !verdict?.corrected && (
        <>
          <div style={hint}>未发现更可信的写法{verdict?.note ? ` · ${verdict.note}` : ""}</div>
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <Button variant="ghost" size="sm" onClick={onClose}>关闭</Button>
          </div>
        </>
      )}
      {phase === "error" && (
        <>
          <div style={{ ...hint, color: "var(--ink)" }}>{err}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, justifyContent: "flex-end" }}>
            <Button variant="secondary" size="sm" onClick={onResearch}>重试</Button>
            <Button variant="ghost" size="sm" onClick={onClose}>取消</Button>
          </div>
        </>
      )}
      {phase === "applied" && (
        <div style={{ ...mono, textAlign: "center" }}>{applyMsg}</div>
      )}
    </div>
  );
}

function Who({ name }) {
  if (!name) return null;
  return (
    <span style={{ fontFamily: "var(--font-sans)", fontSize: "var(--text-sm)", color: "var(--scale)", flex: "none" }}>
      · {name}
    </span>
  );
}

function SectionHead({ idx, title }) {
  return (
    <div style={{ marginTop: 48, display: "flex", alignItems: "center", gap: 10 }}>
      <span style={{
        fontFamily: "var(--font-data)", fontSize: 10, fontWeight: "var(--weight-medium)",
        letterSpacing: "var(--tracking-machine)",
        background: "var(--accent)", color: "var(--on-accent)",
        padding: "2px 7px", borderRadius: "var(--radius-chip)", flex: "none",
      }}>{idx}</span>
      <span style={{
        fontFamily: "var(--font-ui)", fontSize: "var(--text-lg)",
        fontWeight: "var(--weight-display)", color: "var(--txt)",
        letterSpacing: "var(--tracking-display)",
      }}>{title}</span>
      <span style={{ flex: 1, borderTop: "1px dashed var(--track)", alignSelf: "center" }} />
    </div>
  );
}

/** 分章笔记:要点下标 → 从这条开始的章节(章节只是时间轴分组,points 仍平铺;
    章内没有要点的章节不出标题,旧笔记没有 chapters 字段时返回空表) */
function chapterStarts(note) {
  const chs = note?.chapters ?? [];
  const pts = note?.points ?? [];
  const map = new Map();
  chs.forEach((c, k) => {
    const end = chs[k + 1]?.t ?? Infinity;
    const i = pts.findIndex((p) => (p.t ?? 0) >= (c.t ?? 0) && (p.t ?? 0) < end);
    if (i >= 0 && !map.has(i)) map.set(i, c);
  });
  return map;
}

/** 章节标题:比区块标题(SectionHead)低一级,时间码可回跳 */
function ChapterHead({ ch, first, active, onSeek }) {
  return (
    <div style={{
      marginTop: first ? 20 : 40, paddingTop: first ? 0 : 14,
      borderTop: first ? "none" : "1px solid var(--line-faint)",
      display: "flex", alignItems: "baseline", gap: 10, minWidth: 0,
    }}>
      <Timestamp time={ch.ts} active={active} onSeek={onSeek} />
      <span style={{
        fontFamily: "var(--font-ui)", fontSize: "var(--text-base)",
        fontWeight: "var(--weight-display)", color: "var(--dim)",
        letterSpacing: "var(--tracking-display)", minWidth: 0,
      }}>{ch.title}</span>
    </div>
  );
}

function Console({ ep, onToggleRead, tts, onToggleTts, onCycleTtsRate, onToggleQa }) {
  const ttsLabel = tts?.gen?.error ? "朗读失败 · 重试"
    : tts?.waiting ? (tts?.gen ? `合成中 ${tts.gen.done + 1}/${tts.gen.total}` : "等待合成…")
    : tts?.playing ? "停止朗读" : "朗读";
  const statusLabel = ep.statusLabel
    || { ready: "READY", processing: "WORKING", error: "ERROR", off: "QUEUED" }[ep.status];
  return (
    <div style={{
      flex: "none", padding: "18px 28px 12px", boxSizing: "border-box",
      display: "flex", flexDirection: "column", gap: 10,
      animation: "pn-enter var(--dur-slow) var(--ease) both",
    }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
        {/* LCD 机读屏:节目/日期/时长/状态,全部机器数据一屏读出 */}
        <span className="pn-lcd" style={{ flex: "0 1 auto" }}>
          <span style={{
            fontFamily: "var(--font-ui)", fontSize: 12, fontWeight: "var(--weight-medium)",
            minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
          }} title={ep.show}>{ep.show}</span>
          <span style={{ flex: "none" }}>{ep.date}</span>
          <span style={{ flex: "none" }}>{ep.duration}</span>
          <span style={{
            flex: "none",
            color: ep.status === "ready" ? "var(--lcd-ok)" : ep.status === "error" ? "var(--accent)" : "inherit",
            animation: ep.status === "processing" ? "pn-breathe 2s linear infinite" : "none",
          }}>● {statusLabel}</span>
        </span>
        <span style={{ flex: 1 }} />
        {ep.status === "ready" && (
          <>
            {onToggleQa && (
              <Button variant="secondary" size="sm" onClick={() => onToggleQa()}>问答</Button>
            )}
            {(tts?.playing || tts?.waiting) && (
              <Button variant="secondary" size="sm" onClick={() => onCycleTtsRate?.()}>
                {`${tts?.rate ?? 1.5}×`}
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={() => onToggleTts?.()}>{ttsLabel}</Button>
          </>
        )}
        <Button variant={ep.readAt ? "secondary" : "knob"} size="sm" title="快捷键 E" onClick={() => onToggleRead?.()}>
          {ep.readAt ? "已归档 · 撤销" : "归档"}
        </Button>
      </div>
      <div style={{
        fontFamily: "var(--font-ui)", fontSize: "var(--text-xl)",
        fontWeight: "var(--weight-display)", color: "var(--txt)",
        letterSpacing: "var(--tracking-display)", lineHeight: 1.32,
        textWrap: "balance", overflowWrap: "anywhere", maxWidth: 760,
      }}>{ep.title}</div>
    </div>
  );
}

/** 结构目录:从 points 直接派生的零成本导航(宽窗贴在阅读井右缘)。
    行点击滚到对应笔记块;时间码点击回跳播放器;播放位置所在章节亮信号橙。 */
function Toc({ points, chapters, playSec, onSeekSec }) {
  const starts = chapterStarts({ points, chapters });
  const active = playSec > 0 ? points.reduce((acc, p, i) => ((p.t ?? 0) <= playSec ? i : acc), -1) : -1;
  // 手动算 scrollTop 滚阅读井:锚点 offsetParent 就是滚动容器(position relative)
  const jump = (i) => {
    const el = document.querySelector(`[data-tts="point-${i}"]`);
    const sc = el?.closest("[data-reader-scroll]");
    if (el && sc) sc.scrollTo({ top: Math.max(0, el.offsetTop - 16), behavior: "smooth" });
  };
  return (
    <div style={{
      // zIndex 必须高于后渲染的阅读井,否则整条目录栏被盖住收不到点击
      position: "absolute", top: 60, right: 20, bottom: 16, width: 196, zIndex: 2,
      overflow: "auto", display: "flex", flexDirection: "column", gap: 2,
      padding: "8px 8px 8px 12px", boxSizing: "border-box",
      borderLeft: "1px solid var(--line-faint)",
      animation: "pn-enter var(--dur-slow) var(--ease) both",
    }}>
      <StatusLabel tone="dim" style={{ padding: "0 0 6px 10px" }}>结构</StatusLabel>
      {points.map((p, i) => (
        <Fragment key={i}>
        {starts.has(i) && (
          <div title={starts.get(i).title} style={{
            padding: i === 0 ? "0 8px 2px 10px" : "10px 8px 2px 10px",
            fontFamily: "var(--font-ui)", fontSize: "var(--text-xs)", fontWeight: "var(--weight-medium)",
            color: "var(--dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
          }}>{starts.get(i).title}</div>
        )}
        <div
          role="button"
          title={p.h}
          onClick={() => jump(i)}
          onMouseEnter={(e) => { e.currentTarget.style.background = "var(--fill-hover)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
          style={{
            display: "flex", flexDirection: "column", gap: 2, cursor: "pointer",
            padding: "5px 8px 5px 10px", borderRadius: "var(--radius-sm)",
          }}
        >
          <button
            onClick={(e) => { e.stopPropagation(); onSeekSec(p.t ?? 0); }}
            title="回跳到这里播放"
            style={{
              alignSelf: "flex-start", background: "none", border: "none", padding: 0, cursor: "pointer",
              fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)",
              letterSpacing: "var(--tracking-machine)", fontVariantNumeric: "tabular-nums",
              color: i === active ? "var(--signal)" : "var(--scale)",
            }}
          >{p.ts}</button>
          <span style={{
            fontFamily: "var(--font-sans)", fontSize: "var(--text-sm)",
            fontWeight: i === active ? "var(--weight-medium)" : "var(--weight-regular)",
            color: i === active ? "var(--ink)" : "var(--scale)", lineHeight: "var(--leading-tight)",
            overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
          }}>{p.h}</span>
        </div>
        </Fragment>
      ))}
    </div>
  );
}

/** 阅读井容器:NOTES(笔记,默认) / TRANSCRIPT(逐句字幕) 双 tab */
function ReaderTabs({ ep, playFrac, onSeekFrac, transcript, onLoadTranscript, ttsSeg, onRegenerateNote, onRegenerateTranscript, corrections, onResearchTerm, onApplyCorrection, onStartResearch, onAskQuestion, onExportNote, onExportTranscript }) {
  const [tab, setTab] = useState("notes");
  useEffect(() => setTab("notes"), [ep.id]);
  // ===== 井内搜索:query 传给当前 tab 的内容组件,命中总数由它回报,findCur 驱动跳转 =====
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [findCur, setFindCur] = useState(0);
  const [findTotal, setFindTotal] = useState(0);
  const searchRef = useRef(null);
  const q = query.trim().toLowerCase();
  useEffect(() => { setFindCur(0); }, [q, tab]);
  // 命中总数缩小时(字幕晚到/纠正替换后)把当前序号收回范围内,计数不许显示 5/3
  useEffect(() => { setFindCur((c) => (findTotal ? Math.min(c, findTotal - 1) : 0)); }, [findTotal]);
  useEffect(() => { setSearchOpen(false); setQuery(""); }, [ep.id]);
  const closeSearch = () => { setSearchOpen(false); setQuery(""); setFindCur(0); };
  const findNext = (back) => {
    if (!findTotal) return;
    setFindCur((c) => (c + (back ? findTotal - 1 : 1)) % findTotal);
  };
  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === "f" || e.key === "F")) {
        e.preventDefault();
        setSearchOpen(true);
        setTimeout(() => searchRef.current?.focus(), 0);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ===== 导出:随当前 tab 导出笔记(md)/字幕(srt),回执原位短显 =====
  const [exporting, setExporting] = useState(false);
  const [expMsg, setExpMsg] = useState(null); // {text, err}
  const expTimer = useRef(null);
  useEffect(() => { setExpMsg(null); clearTimeout(expTimer.current); }, [tab, ep.id]);
  useEffect(() => () => clearTimeout(expTimer.current), []);
  const doExport = async () => {
    const fn = tab === "notes" ? onExportNote : onExportTranscript;
    if (!fn || exporting) return;
    setExporting(true);
    let msg;
    try { msg = { text: (await fn()) || "已导出" }; }
    catch (e) { msg = { text: String(e), err: true }; }
    setExporting(false);
    setExpMsg(msg);
    clearTimeout(expTimer.current);
    expTimer.current = setTimeout(() => setExpMsg(null), 4000);
  };
  // 阅读井宽度:目录栏只在容得下(中央 648 栏 + 右缘 192)时出现,窄窗不挤压正文
  const wellRef = useRef(null);
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const el = wellRef.current;
    if (!el) return;
    const ob = new ResizeObserver(() => setWide(el.clientWidth >= 1040));
    ob.observe(el);
    return () => ob.disconnect();
  }, []);
  useEffect(() => {
    if (tab === "transcript" && !transcript) onLoadTranscript?.();
  }, [tab, transcript, onLoadTranscript]);

  // 重跑要花钱:两击确认,3 秒不确认自动复位;切 tab/换剧集也复位
  const [confirm, setConfirm] = useState(false);
  const confirmTimer = useRef(null);
  useEffect(() => {
    setConfirm(false);
    clearTimeout(confirmTimer.current);
  }, [tab, ep.id]);
  useEffect(() => () => clearTimeout(confirmTimer.current), []);
  const regenClick = () => {
    if (!confirm) {
      setConfirm(true);
      confirmTimer.current = setTimeout(() => setConfirm(false), 3000);
      return;
    }
    clearTimeout(confirmTimer.current);
    setConfirm(false);
    (tab === "notes" ? onRegenerateNote : onRegenerateTranscript)?.();
  };

  const points = ep.note?.points ?? [];
  return (
    <div ref={wellRef} style={{
      flex: 1, minHeight: 0,
      display: "flex", flexDirection: "column", position: "relative",
    }}>
      {tab === "notes" && wide && points.length >= 3 && (
        <Toc
          points={points}
          chapters={ep.note?.chapters ?? []}
          playSec={playFrac * ep.durationSec}
          onSeekSec={(sec) => onSeekFrac(sec / ep.durationSec)}
        />
      )}
      <div style={{
        flex: "none", display: "flex", alignItems: "center", gap: 12, padding: "0 28px 10px",
      }}>
        <Segmented
          options={[{ value: "notes", label: "笔记" }, { value: "transcript", label: "字幕" }]}
          value={tab}
          onChange={setTab}
          style={{ width: 180, flex: "none" }}
        />
        <span style={{ flex: 1 }} />
        {searchOpen ? (
          <>
            {/* 搜索展开时右侧只留搜索控件,一行永远放得下 */}
            <Input
              ref={searchRef}
              mono={false}
              placeholder={tab === "notes" ? "搜笔记…" : "搜字幕…"}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") findNext(e.shiftKey);
                if (e.key === "Escape") { e.stopPropagation(); closeSearch(); }
              }}
              style={{ flex: "0 1 220px", minWidth: 90, padding: "4px 10px" }}
            />
            <span style={{
              fontFamily: "var(--font-data)", fontSize: "var(--text-xs)",
              letterSpacing: "var(--tracking-machine)", fontVariantNumeric: "tabular-nums",
              color: q && !findTotal ? "var(--accent)" : "var(--dim)", flex: "none",
            }}>{q ? `${findTotal ? findCur + 1 : 0}/${findTotal}` : ""}</span>
            <Button variant="ghost" size="sm" title="上一个(Shift+回车)" onClick={() => findNext(true)}>‹</Button>
            <Button variant="ghost" size="sm" title="下一个(回车)" onClick={() => findNext(false)}>›</Button>
            <Button variant="ghost" size="sm" title="关闭搜索(Esc)" onClick={closeSearch}>✕</Button>
          </>
        ) : (
          <>
            {expMsg && (
              <span style={{
                fontFamily: "var(--font-sans)", fontSize: "var(--text-sm)",
                color: expMsg.err ? "var(--accent)" : "var(--dim)",
                maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                animation: "pn-enter var(--dur) var(--ease) both",
              }} title={expMsg.text}>{expMsg.text}</span>
            )}
            <Button
              variant="ghost" size="sm" title="搜索本页(⌘F)"
              onClick={() => { setSearchOpen(true); setTimeout(() => searchRef.current?.focus(), 0); }}
            >搜索</Button>
            {(tab === "notes" ? onExportNote : onExportTranscript) && (
              <Button
                variant="ghost" size="sm"
                title={tab === "notes" ? "导出 Markdown 到笔记目录" : "导出 SRT 字幕到笔记目录"}
                onClick={doExport}
              >
                {exporting ? "导出中…" : tab === "notes" ? "导出 MD" : "导出 SRT"}
              </Button>
            )}
            <Button
              variant="ghost" size="sm"
              title={tab === "notes" ? "换模型后重跑笔记,不重新转写" : "重新云端转写并重新生成笔记,耗时几分钟"}
              onClick={regenClick}
            >
              {confirm ? "确认重跑?" : tab === "notes" ? "↻ 重新生成" : "↻ 重新转写"}
            </Button>
          </>
        )}
      </div>
      {tab === "notes" ? (
        <Reader
          key={ep.id} ep={ep} playFrac={playFrac} onSeekFrac={onSeekFrac} ttsSeg={ttsSeg}
          corrections={corrections} onResearchTerm={onResearchTerm} onApplyCorrection={onApplyCorrection}
          onStartResearch={onStartResearch} onAskQuestion={onAskQuestion}
          query={q} findCur={findCur} onFindTotal={setFindTotal}
        />
      ) : (
        <Transcript
          key={ep.id}
          sentences={transcript}
          speakers={ep.note?.speakers}
          playSec={playFrac * ep.durationSec}
          onSeekSec={(sec) => onSeekFrac(sec / ep.durationSec)}
          query={q} findCur={findCur} onFindTotal={setFindTotal}
        />
      )}
    </div>
  );
}

function Reader({ ep, playFrac, onSeekFrac, ttsSeg, corrections, onResearchTerm, onApplyCorrection, onStartResearch, onAskQuestion, query, findCur, onFindTotal }) {
  const note = ep.note;
  // 会议纪要专有区块(decisions/actions)只在非空时出现;区块序号随之顺延
  const decisions = note.decisions ?? [];
  const actions = note.actions ?? [];
  const meeting = ep.source === "file";
  let secNo = 0;
  const secIdx = () => String(++secNo).padStart(2, "0");
  const mkSeek = (t) => () => onSeekFrac(t / ep.durationSec);
  const isActive = (t) => Math.abs(t / ep.durationSec - playFrac) < 0.015;
  const contRef = useRef(null);
  // 朗读到哪段,视口跟到哪段
  useEffect(() => {
    if (!ttsSeg) return;
    document.querySelector(`[data-tts="${ttsSeg}"]`)
      ?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [ttsSeg]);
  /** 卡片类块(自带底色)的朗读高亮 */
  const hl = (key) => (ttsSeg === key
    ? { background: "var(--fill-active)", outline: "1px solid var(--line-soft)" }
    : {});
  /** 纠正标记:文本统一经 Marked 渲染;搜索时叠加命中词反色 */
  const M = (text) => <Marked text={text} corrections={corrections} query={query} />;
  const chStarts = useMemo(() => chapterStarts(note), [note]);

  // ===== 井内搜索:按块收集命中(顺序与渲染顺序一致),findCur 变化滚到命中块并 flash =====
  const findKeys = useMemo(() => {
    if (!query) return [];
    const has = (...ts) => ts.filter(Boolean).join(" ").toLowerCase().includes(query);
    const keys = [];
    if (has(note.tldr)) keys.push("tldr");
    decisions.forEach((d, i) => { if (has(d)) keys.push(`dec-${i}`); });
    actions.forEach((a, i) => { if (has(a.who, a.what, a.due)) keys.push(`act-${i}`); });
    note.points.forEach((p, i) => { if (has(p.h, p.q, p.body, p.who)) keys.push(`point-${i}`); });
    note.quotes.forEach((x, i) => { if (has(x.text, x.who)) keys.push(`quote-${i}`); });
    note.resources.forEach((r, i) => { if (has(r.name, r.note)) keys.push(`res-${i}`); });
    note.questions.forEach((x, i) => { if (has(x)) keys.push(`q-${i}`); });
    return keys;
  }, [note, decisions, actions, query]);
  useEffect(() => { onFindTotal?.(findKeys.length); }, [findKeys, onFindTotal]);
  useEffect(() => {
    if (!query || !findKeys.length) return;
    const key = findKeys[Math.min(findCur ?? 0, findKeys.length - 1)];
    const sc = contRef.current;
    const el = sc?.querySelector(`[data-find="${key}"]`);
    if (!el || !sc) return;
    // getBoundingClientRect 相对滚动容器换算:命中块可能嵌在 pn-card 等中间层里,offsetTop 不可靠
    const top = sc.scrollTop + el.getBoundingClientRect().top - sc.getBoundingClientRect().top - 96;
    sc.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    el.style.animation = "none";
    void el.offsetWidth; // 重排以重启动画
    el.style.animation = "pn-flash var(--dur-slow) var(--ease) 2 both";
  }, [query, findKeys, findCur]);

  // ===== 划词纠正:选中 → 右键菜单「核实」→ 浮层(都在滚动内容里,随文滚动) =====
  const [menu, setMenu] = useState(null); // 划词 {term, context, tooLong, top, left} | 块 {block:true, count, top, left}
  const [sel, setSel] = useState(null); // {term, context, top, left}
  const [phase, setPhase] = useState("loading");
  const [verdict, setVerdict] = useState(null);
  const [err, setErr] = useState("");
  const [applyMsg, setApplyMsg] = useState("");
  const reqRef = useRef(0);
  const closeSel = () => { reqRef.current += 1; setSel(null); setMenu(null); setVerdict(null); setErr(""); };
  // ===== 块级多选:无选区右键落块 → 选中进多选模式,块前浮出多选框 =====
  const [picked, setPicked] = useState(() => new Set()); // blockId 集合
  const togglePick = (id) => setPicked((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") { closeSel(); setPicked(new Set()); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /** 右键 → 自定义菜单。消歧:有文字选区走划词核实;无选区落在块上走块级多选 */
  const onContextMenu = (e) => {
    const cont = contRef.current;
    if (!cont) return;
    e.preventDefault();
    const s = window.getSelection();
    let text = (s?.toString() ?? "").trim().replace(/\s*\n\s*/g, " ");
    if (!text) {
      const blockEl = e.target.closest?.("[data-block]");
      if (blockEl) {
        const next = new Set(picked);
        next.add(blockEl.getAttribute("data-block"));
        setPicked(next);
        const cr = cont.getBoundingClientRect();
        reqRef.current += 1;
        setSel(null);
        setVerdict(null);
        setErr("");
        setMenu({
          block: true, count: next.size,
          top: e.clientY - cr.top + cont.scrollTop + 4,
          left: Math.min(Math.max(e.clientX - cr.left + cont.scrollLeft, 8), Math.max(cr.width - 300, 8)),
        });
        return;
      }
    }
    // 60 字上限只约束「核实」(它要拿选中词做全文替换);「追问」引用一整段是正常用法,不设限
    const tooLong = text.length > 60;
    // 语境:选区所在文本节点前后各 ~80 字,供查证 LLM 定位;blockId 供追问取所在分块
    let context = "";
    let blockId = null;
    if (text && s.rangeCount > 0) {
      const range = s.getRangeAt(0);
      if (!cont.contains(range.commonAncestorContainer)) return;
      const para = range.startContainer.textContent || "";
      const idx = para.indexOf(text);
      context = idx >= 0
        ? para.slice(Math.max(0, idx - 80), idx + text.length + 80)
        : para.slice(0, 160);
      const anchor = range.commonAncestorContainer;
      const el = anchor.nodeType === 1 ? anchor : anchor.parentElement;
      blockId = el?.closest?.("[data-block]")?.getAttribute("data-block") ?? null;
    }
    const cr = cont.getBoundingClientRect();
    const top = e.clientY - cr.top + cont.scrollTop + 4;
    const left = Math.min(Math.max(e.clientX - cr.left + cont.scrollLeft, 8), Math.max(cr.width - 300, 8));
    reqRef.current += 1;
    setSel(null);
    setVerdict(null);
    setErr("");
    setMenu({ term: text, context, blockId, tooLong, top, left });
  };

  const research = async (target) => {
    const req = ++reqRef.current;
    setPhase("loading");
    setErr("");
    try {
      const v = await onResearchTerm(target.term, target.context);
      if (reqRef.current !== req) return; // 已关闭/换词,丢弃过期结果
      setVerdict(v);
      setPhase("done");
    } catch (e) {
      if (reqRef.current !== req) return;
      setErr(String(e));
      setPhase("error");
    }
  };
  /** 菜单选「核实」:菜单原位换成查证浮层,立即发起查证 */
  const verifyFromMenu = () => {
    if (!menu?.term || menu.tooLong) return;
    const target = { term: menu.term, context: menu.context, top: menu.top, left: menu.left };
    setMenu(null);
    setSel(target);
    research(target);
  };
  /** 菜单选「核查分块」:按阅读顺序收块文本(取当前值,已应用的纠正自然带上)→ 开抽屉 */
  const verifyBlocksFromMenu = () => {
    const data = (id) => blockData(note, id);
    const order = [
      "tldr",
      ...note.points.map((_, i) => `point-${i}`),
      ...note.quotes.map((_, i) => `quote-${i}`),
      ...note.resources.map((_, i) => `res-${i}`),
    ];
    const blocks = order.filter((id) => picked.has(id)).map(data).filter(Boolean);
    if (!blocks.length) return;
    setMenu(null);
    setPicked(new Set());
    onStartResearch?.(blocks);
  };
  /** 菜单选「追问」:选中原文 + 所在分块(带时间戳/说话人)一起交给问答抽屉,
      分块找不到时退化成只带引文——后端会因为没有时间戳而退回全文,不会答错位置 */
  const askFromMenu = () => {
    if (!menu?.term) return;
    const blk = blockData(note, menu.blockId);
    const cite = {
      quote: menu.term,
      blockText: blk?.text || menu.context || menu.term,
      ts: blk?.ts || "",
      who: blk?.who || "",
      sec: blk?.sec ?? null,
    };
    setMenu(null);
    onAskQuestion?.({ cite });
  };
  const clearPicks = () => { setPicked(new Set()); setMenu(null); };
  /** 多选模式下块前浮出的多选框(负偏移进左侧留白,不挤压原文) */
  const PickBox = ({ id, top = 2 }) => (picked.size > 0 ? (
    <span style={{ position: "absolute", left: -28, top, animation: "pn-pop var(--dur) var(--ease) both" }}>
      <Checkbox checked={picked.has(id)} onChange={() => togglePick(id)} />
    </span>
  ) : null);
  const doResearch = () => { if (sel) research(sel); }; // error 态「重试」
  const doApply = async () => {
    if (!sel || !verdict?.corrected) return;
    const req = reqRef.current;
    try {
      const n = await onApplyCorrection(sel.term, verdict.corrected, verdict.evidenceUrl ?? null, verdict.confidence);
      if (reqRef.current !== req) return;
      setApplyMsg(n > 0 ? `已替换 ${n} 处` : "已记入词表");
      setPhase("applied");
      setTimeout(() => closeSel(), 900);
    } catch (e) {
      if (reqRef.current !== req) return;
      setErr(String(e));
      setPhase("error");
    }
  };

  return (
    <div
      ref={contRef}
      data-reader-scroll=""
      onContextMenu={onContextMenu}
      onMouseDown={() => { if (menu) setMenu(null); }}
      style={{ flex: 1, minHeight: 0, overflow: "auto", position: "relative", animation: "pn-enter var(--dur-slow) var(--ease) both" }}
    >
      {menu && (
        <ContextMenu
          menu={menu} onVerify={verifyFromMenu} onClose={() => setMenu(null)}
          onAsk={onAskQuestion ? () => { askFromMenu(); } : undefined}
          onVerifyBlocks={verifyBlocksFromMenu} onClearPicks={clearPicks}
        />
      )}
      {sel && (
        <CorrectionPopover
          sel={sel} phase={phase} verdict={verdict} err={err} applyMsg={applyMsg}
          onResearch={doResearch} onApply={doApply} onClose={closeSel}
        />
      )}
      <div style={{ maxWidth: 680, margin: "0 auto", padding: "28px 48px 64px", boxSizing: "border-box" }}>
        <div data-tts="tldr" data-block="tldr" data-find="tldr" style={{
          position: "relative",
          borderBottom: "1px solid var(--line-faint)",
          borderRadius: "var(--radius)", padding: "4px 0 24px",
          display: "flex", flexDirection: "column", gap: 10,
          transition: "background var(--dur) var(--ease)",
          ...hl("tldr"),
        }}>
          <PickBox id="tldr" top={4} />
          <StatusLabel tone="dim">一句话</StatusLabel>
          <span style={{
            fontFamily: "var(--font-serif)", fontSize: "var(--text-lg)",
            fontWeight: "var(--weight-regular)", color: "var(--ink)", lineHeight: 1.75,
            letterSpacing: "var(--tracking-display)", textWrap: "pretty",
          }}>{M(note.tldr)}</span>
        </div>

        {decisions.length > 0 && (
          <>
            <SectionHead idx={secIdx()} title="定下来的事" />
            <div className="pn-card" style={{ marginTop: 12, padding: "6px 20px" }}>
              {decisions.map((d, i) => (
                <div key={i} data-find={`dec-${i}`} style={{
                  display: "flex", gap: 10, alignItems: "baseline", padding: "10px 0",
                  borderBottom: i === decisions.length - 1 ? "none" : "1px solid var(--line-faint)",
                }}>
                  <span style={{
                    fontFamily: "var(--font-data)", fontSize: "var(--text-xs)",
                    letterSpacing: "var(--tracking-machine)", color: "var(--dim)", flex: "none",
                  }}>D{i + 1}</span>
                  <span style={{
                    fontFamily: "var(--font-ui)", fontSize: "var(--text-base)",
                    fontWeight: "var(--weight-medium)", color: "var(--txt)",
                    lineHeight: "var(--leading-note)", textWrap: "pretty",
                  }}>{M(d)}</span>
                </div>
              ))}
            </div>
          </>
        )}

        {actions.length > 0 && (
          <>
            <SectionHead idx={secIdx()} title="行动项" />
            <div style={{ marginTop: 8 }}>
              {actions.map((a, i) => (
                <div key={i} data-find={`act-${i}`} style={{
                  display: "grid", gridTemplateColumns: "minmax(72px, 120px) minmax(0, 1fr) auto",
                  columnGap: 16, alignItems: "baseline", padding: "11px 0",
                  borderBottom: i === actions.length - 1 ? "none" : "1px solid var(--line-faint)",
                }}>
                  <span style={{
                    fontFamily: "var(--font-ui)", fontSize: "var(--text-base)",
                    fontWeight: "var(--weight-medium)", color: "var(--txt)",
                    overflowWrap: "anywhere", minWidth: 0,
                  }}>{M(a.who)}</span>
                  <span style={{
                    fontFamily: "var(--font-ui)", fontSize: "var(--text-base)",
                    color: "var(--txt)", lineHeight: "var(--leading-note)",
                    overflowWrap: "anywhere", minWidth: 0,
                  }}>{M(a.what)}</span>
                  <span style={{
                    fontFamily: "var(--font-data)", fontSize: "var(--text-xs)",
                    letterSpacing: "var(--tracking-machine)", fontVariantNumeric: "tabular-nums",
                    color: a.due ? "var(--accent)" : "var(--faint)", flex: "none",
                  }}>{a.due || "未定期限"}</span>
                </div>
              ))}
            </div>
          </>
        )}

        <SectionHead idx={secIdx()} title={meeting ? "议题与讨论" : "核心观点"} />
        {note.points.map((p, i) => (
          <Fragment key={i}>
          {chStarts.has(i) && (
            <ChapterHead ch={chStarts.get(i)} first={i === 0}
              active={playFrac > 0 && isActive(chStarts.get(i).t ?? 0)} onSeek={mkSeek(chStarts.get(i).t ?? 0)} />
          )}
          <div data-tts={`point-${i}`} data-block={`point-${i}`} data-find={`point-${i}`} style={{
            position: "relative",
            display: "flex", flexDirection: "column", gap: 8,
            borderRadius: "var(--radius)",
            transition: "background var(--dur) var(--ease)",
            // 负外边距 + 等量内边距:高亮出现底色时文字不位移
            ...(ttsSeg === `point-${i}`
              ? { background: "var(--fill-active)", padding: "12px 16px", margin: "12px -16px 0" }
              : { padding: 0, margin: "24px 0 0" }),
          }}>
            <PickBox id={`point-${i}`} />
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <Timestamp time={p.ts} active={isActive(p.t)} onSeek={mkSeek(p.t)} />
              <span style={{
                fontFamily: "var(--font-sans)", fontSize: "var(--text-base)",
                fontWeight: "var(--weight-medium)", color: "var(--ink)", minWidth: 0,
              }}>{M(p.h)}</span>
              <Who name={p.who} />
            </div>
            {p.q && (
              <div style={{
                fontFamily: "var(--font-sans)", fontSize: "var(--text-sm)",
                color: "var(--dim)", lineHeight: "var(--leading-note)", textWrap: "pretty",
              }}>问 · {M(p.q)}</div>
            )}
            <div style={{
              fontFamily: "var(--font-sans)", fontSize: "var(--text-base)",
              color: "var(--ink)", lineHeight: "var(--leading-note)", textWrap: "pretty",
            }}>{M(p.body)}</div>
          </div>
          </Fragment>
        ))}

        {note.quotes.length > 0 && <SectionHead idx={secIdx()} title="值得记住的话" />}
        {note.quotes.map((q, i) => (
          <div key={i} data-tts={`quote-${i}`} data-block={`quote-${i}`} data-find={`quote-${i}`} style={{
            position: "relative",
            display: "flex", flexDirection: "column", gap: 8,
            borderRadius: "var(--radius)",
            transition: "background var(--dur) var(--ease)",
            // 负外边距 + 等量内边距:朗读高亮出现底色时文字不位移
            ...(ttsSeg === `quote-${i}`
              ? { background: "var(--fill-active)", padding: "12px 16px", margin: "12px -16px 0" }
              : { padding: 0, margin: "24px 0 0" }),
          }}>
            <PickBox id={`quote-${i}`} />
            <div className="pn-card" style={{ padding: "16px 20px", display: "flex", flexDirection: "column", gap: 10 }}>
              <span style={{
                fontFamily: "var(--font-ui)", fontSize: "var(--text-base)",
                fontWeight: "var(--weight-medium)",
                color: "var(--txt)", lineHeight: 1.8,
                letterSpacing: "var(--tracking-display)", textWrap: "pretty",
              }}>「{M(q.text)}」</span>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Timestamp time={q.ts} active={isActive(q.t)} onSeek={mkSeek(q.t)} />
                <Who name={q.who} />
              </div>
            </div>
          </div>
        ))}

        <SectionHead idx={secIdx()} title="提到的资源" />
        <div style={{ marginTop: 8 }}>
          {note.resources.length === 0 && (
            <div style={{ padding: "12px 0", fontFamily: "var(--font-sans)", fontSize: "var(--text-base)", color: "var(--scale)" }}>无</div>
          )}
          {note.resources.map((r, i) => (
            <div key={i} data-block={`res-${i}`} data-find={`res-${i}`} style={{
              position: "relative",
              display: "grid", gridTemplateColumns: "minmax(140px, 200px) minmax(0, 1fr)", columnGap: 24,
              alignItems: "baseline",
              padding: "13px 0",
              borderBottom: i === note.resources.length - 1 ? "none" : "1px solid var(--line-faint)",
            }}>
              <PickBox id={`res-${i}`} top={13} />
              <span style={{
                fontFamily: "var(--font-sans)", fontSize: "var(--text-base)",
                fontWeight: "var(--weight-medium)", color: "var(--ink)", minWidth: 0,
                overflowWrap: "anywhere",
              }}>{M(r.name)}</span>
              <span style={{
                fontFamily: "var(--font-sans)", fontSize: "var(--text-sm)",
                color: "var(--scale)", lineHeight: 1.65, minWidth: 0,
                overflowWrap: "anywhere",
              }}>{M(r.note)}</span>
            </div>
          ))}
        </div>

        {note.questions.length > 0 && <SectionHead idx={secIdx()} title={meeting ? "未决问题" : "我可能想深挖的"} />}
        {note.questions.map((q, i) => (
          <div
            key={i}
            data-find={`q-${i}`}
            role={onAskQuestion ? "button" : undefined}
            tabIndex={onAskQuestion ? 0 : undefined}
            title={onAskQuestion ? "在问答里追问这个问题" : undefined}
            onClick={onAskQuestion ? () => onAskQuestion({ prefill: q }) : undefined}
            onKeyDown={onAskQuestion ? (e) => {
              if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onAskQuestion({ prefill: q }); }
            } : undefined}
            onMouseEnter={(e) => {
              if (!onAskQuestion) return;
              e.currentTarget.style.background = "var(--fill-hover)";
              const arrow = e.currentTarget.querySelector("[data-ask-arrow]");
              if (arrow) arrow.style.color = "var(--signal)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = "transparent";
              const arrow = e.currentTarget.querySelector("[data-ask-arrow]");
              if (arrow) arrow.style.color = "var(--scale)";
            }}
            style={{
              display: "flex", gap: 8, marginTop: 12, alignItems: "baseline",
              padding: "4px 8px", margin: "12px -8px 0", borderRadius: "var(--radius-sm)",
              cursor: onAskQuestion ? "pointer" : "default",
              transition: "background var(--dur) var(--ease)",
            }}
          >
            <span style={{
              fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)",
              letterSpacing: "var(--tracking-machine)", color: "var(--scale)", flex: "none",
            }}>Q{i + 1}</span>
            <span style={{
              fontFamily: "var(--font-sans)", fontSize: "var(--text-base)",
              color: "var(--ink)", lineHeight: "var(--leading-note)", flex: 1,
            }}>{M(q)}</span>
            {onAskQuestion && (
              <span data-ask-arrow="" style={{
                fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)",
                letterSpacing: "var(--tracking-machine)", color: "var(--scale)", flex: "none",
                transition: "color var(--dur) var(--ease)",
              }}>追问 →</span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/** 走带图标:▶ 播放 / ⏸ 暂停(CSS 绘制,不引图标库);承在 accent 实底圆钮上 */
function PlayGlyph() {
  return (
    <span style={{
      width: 0, height: 0, borderStyle: "solid",
      borderWidth: "7px 0 7px 11px",
      borderColor: "transparent transparent transparent var(--on-accent)",
      marginLeft: 3, // 三角形视觉居中补偿
    }} />
  );
}
function PauseGlyph() {
  return (
    <span style={{ display: "flex", gap: 3.5 }}>
      <i style={{ display: "block", width: 3.5, height: 13, background: "var(--on-accent)", borderRadius: 1 }} />
      <i style={{ display: "block", width: 3.5, height: 13, background: "var(--on-accent)", borderRadius: 1 }} />
    </span>
  );
}

function Player({ ep, playFrac, playing, speed, downloadPct, onTogglePlay, onSeekFrac, onCycleSpeed, bars }) {
  const anchors = ep.note ? ep.note.points.map((p) => p.t / ep.durationSec) : [];
  const downloading = downloadPct != null;
  // 窄窗(抽屉挤压主列)时收起总时长,波形永远不许被文字叠上
  const rootRef = useRef(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ob = new ResizeObserver(() => setNarrow(el.clientWidth < 560));
    ob.observe(el);
    return () => ob.disconnect();
  }, []);
  return (
    <div ref={rootRef} className="pn-player" style={{
      flex: "none", gap: narrow ? 10 : undefined,
    }}>
      <button
        onClick={downloading ? undefined : onTogglePlay}
        style={{
          flex: "none", width: 38, height: 38, padding: 0,
          borderRadius: 999, border: "none", cursor: downloading ? "default" : "pointer",
          background: "var(--accent)", color: "var(--on-accent)",
          boxShadow: "var(--shadow-key)",
          display: "inline-flex", alignItems: "center", justifyContent: "center",
          opacity: downloading ? 0.75 : 1,
          transition: "filter var(--dur) var(--ease)",
        }}
        onMouseEnter={(e) => { e.currentTarget.style.filter = "brightness(1.08)"; }}
        onMouseLeave={(e) => { e.currentTarget.style.filter = "none"; }}
        aria-label={downloading ? "音频下载中" : playing ? "暂停" : "播放"}
        title={playing ? "暂停(回车)" : "播放(回车)"}
      >
        {downloading
          ? <span style={{ fontSize: 10, fontFamily: "var(--font-data)", fontVariantNumeric: "tabular-nums" }}>{downloadPct}%</span>
          : playing ? <PauseGlyph /> : <PlayGlyph />}
      </button>
      <span style={{
        fontFamily: "var(--font-data)", fontSize: "var(--text-xs)",
        letterSpacing: "var(--tracking-machine)", fontVariantNumeric: "tabular-nums",
        color: "var(--dim)", flex: "none",
      }}>{fmt(playFrac * ep.durationSec)}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <Waveform bars={bars} progress={playFrac} anchors={anchors} height={36} onSeek={onSeekFrac} />
      </div>
      {!narrow && (
        <span style={{
          fontFamily: "var(--font-data)", fontSize: "var(--text-xs)",
          letterSpacing: "var(--tracking-machine)", fontVariantNumeric: "tabular-nums",
          color: "var(--faint)", flex: "none",
        }}>{ep.duration}</span>
      )}
      <Button
        variant="secondary" size="sm" onClick={onCycleSpeed}
        style={{
          flex: "none", fontFamily: "var(--font-data)", fontVariantNumeric: "tabular-nums",
        }}
        title="切换倍速"
      >
        {speed.toFixed(1)}×
      </Button>
    </div>
  );
}

const STAGE_ZH = { KEY: "密钥", RESOLVE: "解析", TRANSCRIBE: "转写", SUMMARIZE: "生成笔记" };

/** 非就绪态的右侧井:处理中 / 错误 / 排队 */
function StateWell({ ep, onRetry, onGoSettings }) {
  if (ep.status === "processing") {
    return (
      <Center>
        <IndicatorLight status="processing" label={ep.statusLabel || "运行中"} />
        {ep.elapsed && (
          <div style={{
            fontFamily: "var(--font-mono)", fontSize: "var(--text-xl)",
            letterSpacing: "var(--tracking-machine)", fontVariantNumeric: "tabular-nums", color: "var(--ink)",
          }}>{ep.elapsed}</div>
        )}
        <Hint>云端处理中,通常需要几分钟。完成后笔记出现在这里。</Hint>
      </Center>
    );
  }
  if (ep.status === "error") {
    const needsKey = ep.errStage === "KEY";
    return (
      <Center>
        <IndicatorLight status="error" label={`${STAGE_ZH[ep.errStage] ?? "管线"}失败`} />
        <Hint ink>{ep.errReason}</Hint>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8 }}>
          {needsKey
            ? <Button variant="secondary" size="sm" onClick={onGoSettings}>去设置</Button>
            : <Button variant="secondary" size="sm" onClick={onRetry}>重试</Button>}
        </div>
      </Center>
    );
  }
  return (
    <Center>
      <IndicatorLight status="off" label="排队中" />
      <Hint>排在队列里,前面的磁带处理完成后自动开始。</Hint>
    </Center>
  );
}
const Center = ({ children }) => (
  <div style={{
    flex: 1,
    display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 16,
    animation: "pn-enter var(--dur-slow) var(--ease) both",
  }}>{children}</div>
);
const Hint = ({ children, ink }) => (
  <div style={{
    fontFamily: "var(--font-sans)", fontSize: "var(--text-sm)",
    color: ink ? "var(--ink)" : "var(--scale)", lineHeight: "var(--leading-note)",
    maxWidth: 400, textAlign: "center",
  }}>{children}</div>
);

export function NoteView({ ep, playFrac, playing, speed, bars, downloadPct, transcript, onLoadTranscript, onTogglePlay, onSeekFrac, onCycleSpeed, onToggleRead, tts, ttsSeg, onToggleTts, onCycleTtsRate, onRegenerateNote, onRegenerateTranscript, corrections, onResearchTerm, onApplyCorrection, onResearchBlocks, onCancelResearch, qaApi, onExportNote, onExportTranscript, onRetry, onGoSettings }) {
  // ===== 块级核查会话(放这层:Reader 切 tab 会卸载,抽屉要活过 tab 切换) =====
  const [session, setSession] = useState(null);
  const researchReq = useRef(null); // 当前 reqId;过期事件丢弃
  // ===== 问答抽屉:与核查抽屉互斥(并排放不下,语境也不同) =====
  const [qaOpen, setQaOpen] = useState(false);
  // 两条入口分开:深挖问题是现成的问题,填进输入框;划词追问是引用,挂在输入框上方
  const [qaPrefill, setQaPrefill] = useState(null);
  const [qaCite, setQaCite] = useState(null);
  const cancelResearch = () => {
    if (researchReq.current) {
      onCancelResearch?.(researchReq.current);
      researchReq.current = null;
    }
  };
  /** 发起核查:先中止旧会话;错误也走 error 事件进时间线,invoke 的 reject 静默 */
  const startResearch = (blocks) => {
    cancelResearch();
    setQaOpen(false);
    const reqId = crypto.randomUUID();
    researchReq.current = reqId;
    setSession(startSession(reqId, blocks.length));
    onResearchBlocks?.(reqId, blocks, (ev) => {
      if (researchReq.current !== reqId) return;
      setSession((s) => reduceEvent(s, ev));
    })?.catch?.(() => {});
  };
  const closeResearch = () => { cancelResearch(); setSession(null); };
  /** 打开问答:关掉核查抽屉腾位。
      包一层对象是为了每次调用都拿到新身份——同一个问题连点两次也要能重新填进去 */
  const openQa = ({ prefill, cite } = {}) => {
    cancelResearch();
    setSession(null);
    setQaPrefill(prefill ? { text: prefill } : null);
    setQaCite(cite ? { ...cite } : null);
    setQaOpen(true);
  };
  // 切剧集:中止并收抽屉(cleanup 在 id 变化与卸载时跑)
  useEffect(() => () => {
    cancelResearch(); setSession(null); setQaOpen(false); setQaPrefill(null); setQaCite(null);
  }, [ep?.id]);

  if (!ep) return null;
  // 抽屉永远并排(左中右三栏),不做覆盖式浮层:正文可以被压窄,但不许被盖住
  return (
    <div style={{ flex: 1, minWidth: 0, display: "flex", position: "relative" }}>
      {/* 中栏 position:relative:玻璃皮的悬浮播放器以中栏为锚,不越界压到抽屉 */}
      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", position: "relative" }}>
        <Console
          key={ep.id} ep={ep} onToggleRead={onToggleRead} tts={tts} onToggleTts={onToggleTts} onCycleTtsRate={onCycleTtsRate}
          onToggleQa={ep.note && qaApi ? () => (qaOpen ? setQaOpen(false) : openQa()) : undefined}
        />
        {ep.status === "ready" && ep.note ? (
          <>
            <ReaderTabs
              ep={ep} playFrac={playFrac} onSeekFrac={onSeekFrac}
              transcript={transcript} onLoadTranscript={onLoadTranscript}
              ttsSeg={ttsSeg}
              onRegenerateNote={onRegenerateNote}
              onRegenerateTranscript={onRegenerateTranscript}
              corrections={corrections}
              onResearchTerm={onResearchTerm}
              onApplyCorrection={onApplyCorrection}
              onStartResearch={startResearch}
              onAskQuestion={qaApi ? openQa : undefined}
              onExportNote={onExportNote}
              onExportTranscript={onExportTranscript}
            />
            <Player
              ep={ep} playFrac={playFrac} playing={playing} speed={speed} bars={bars} downloadPct={downloadPct}
              onTogglePlay={onTogglePlay} onSeekFrac={onSeekFrac} onCycleSpeed={onCycleSpeed}
            />
          </>
        ) : (
          <StateWell ep={ep} onRetry={onRetry} onGoSettings={onGoSettings} />
        )}
      </div>
      {session ? (
        <ResearchDrawer
          session={session}
          onAbort={() => onCancelResearch?.(researchReq.current)}
          onClose={closeResearch}
          onApply={onApplyCorrection}
        />
      ) : qaOpen && qaApi && ep.note ? (
        <QaDrawer
          ep={ep}
          api={qaApi}
          prefill={qaPrefill}
          cite={qaCite}
          onSeekSec={(sec) => onSeekFrac(sec / ep.durationSec)}
          onClose={() => setQaOpen(false)}
        />
      ) : null}
    </div>
  );
}
