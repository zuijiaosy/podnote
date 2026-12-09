// 订阅更新确认弹层:检查只读节目页不花钱,转写与笔记要花钱——由用户勾选要同步的单集
// 默认一集都不勾:不是每集都想听,花钱的动作必须用户显式触发
import { useState } from "react";
import { Button, Checkbox } from "../components/core.jsx";
import { StatusLabel } from "../components/instrument.jsx";

const fmtDur = (sec) => {
  if (!sec) return "";
  const m = Math.round(sec / 60);
  return m >= 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m} 分钟`;
};

export function SubUpdates({ items = [], onSync, onIgnore, onLater }) {
  const [picked, setPicked] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const toggle = (eid, on) => setPicked((s) => {
    const n = new Set(s);
    if (on) n.add(eid); else n.delete(eid);
    return n;
  });
  const allOn = items.length > 0 && picked.size === items.length;
  const totalSec = items.filter((e) => picked.has(e.eid)).reduce((a, e) => a + (e.durationSec || 0), 0);

  const act = async (fn) => {
    if (busy) return;
    setBusy(true);
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr(String(e));
      setBusy(false);
    }
  };

  return (
    <div
      onClick={onLater}
      style={{
        position: "absolute", inset: 0, background: "rgba(33,30,25,0.22)",
        display: "flex", alignItems: "center", justifyContent: "center", zIndex: 10,
        animation: "pn-fade var(--dur) var(--ease) both",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="订阅有更新"
        style={{
          width: 480, maxHeight: "min(560px, calc(100% - 48px))",
          background: "var(--surface-2)", border: "1px solid var(--line-faint)",
          boxShadow: "var(--shadow-pop)",
          backdropFilter: "blur(var(--blur)) saturate(1.6)", // 玻璃皮肤半透明面:不糊住底下正文
          WebkitBackdropFilter: "blur(var(--blur)) saturate(1.6)",
          borderRadius: "var(--radius)", padding: 24, boxSizing: "border-box",
          display: "flex", flexDirection: "column", gap: 16,
          animation: "pn-enter var(--dur-slow) var(--ease) both",
        }}
      >
        <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
          <span style={{
            fontFamily: "var(--font-serif)", fontSize: "var(--text-lg)",
            fontWeight: "var(--weight-display)", letterSpacing: "var(--tracking-display)",
            color: "var(--txt)",
          }}>订阅有更新</span>
          <StatusLabel tone="dim">{items.length} 集新单集</StatusLabel>
          <span style={{ flex: 1 }} />
          <Button variant="ghost" size="sm" onClick={() => setPicked(allOn ? new Set() : new Set(items.map((e) => e.eid)))}>
            {allOn ? "全不选" : "全选"}
          </Button>
        </div>

        <div style={{ fontFamily: "var(--font-ui)", fontSize: "var(--text-sm)", color: "var(--dim)", lineHeight: 1.6 }}>
          勾选想要的单集再同步。同步会云端转写并生成笔记，消耗你的 API 额度。
        </div>

        <div style={{ overflow: "auto", minHeight: 0, display: "flex", flexDirection: "column" }}>
          {items.map((e, i) => (
            <div
              key={e.eid}
              role="button"
              style={{
                display: "flex", alignItems: "flex-start", gap: 12, padding: "12px 0",
                borderBottom: i === items.length - 1 ? "none" : "1px solid var(--line-faint)",
                cursor: "pointer",
              }}
              onClick={() => toggle(e.eid, !picked.has(e.eid))}
            >
              <Checkbox checked={picked.has(e.eid)} onChange={(on) => toggle(e.eid, on)} style={{ marginTop: 2 }} />
              <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{
                  fontFamily: "var(--font-ui)", fontSize: "var(--text-base)", color: "var(--txt)",
                  overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                }}>{e.title}</span>
                <span style={{ fontFamily: "var(--font-ui)", fontSize: "var(--text-sm)", color: "var(--dim)", fontVariantNumeric: "tabular-nums" }}>
                  {[e.show, e.pubDate?.slice(0, 10), fmtDur(e.durationSec)].filter(Boolean).join(" · ")}
                </span>
              </span>
            </div>
          ))}
        </div>

        {err && <StatusLabel tone="signal">{err}</StatusLabel>}

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Button variant="ghost" size="sm" onClick={onLater} disabled={busy}>稍后</Button>
          <Button
            variant="secondary" size="sm" disabled={busy}
            onClick={() => act(onIgnore)}
            title="这些单集以后不再提示；仍可手动粘贴链接添加"
          >全部忽略</Button>
          <span style={{ flex: 1 }} />
          {totalSec > 0 && (
            <span style={{ fontFamily: "var(--font-ui)", fontSize: "var(--text-sm)", color: "var(--dim)" }}>
              共 {fmtDur(totalSec)}
            </span>
          )}
          <Button
            variant="knob" size="md" disabled={busy || picked.size === 0}
            onClick={() => act(() => onSync([...picked]))}
          >
            {busy ? "同步中…" : picked.size > 0 ? `同步 ${picked.size} 集` : "同步"}
          </Button>
        </div>
      </div>
    </div>
  );
}
