// chapters — 长播客切章(纯规则,不花钱):分章生成笔记的第一步
// 优先用 shownotes 的章节时间戳;没有或不可信时按 ~12 分钟窗口在说话人切换处切。
// 切出的段只决定"每次 LLM 调用看哪一段转写",章节标题由逐章调用产出。
use serde_json::Value;

/// 低于这个时长的节目整期一次生成就够细,不切章
pub const MIN_CHAPTERED_SEC: u64 = 20 * 60;
/// 段的下限:shownotes 章节常细到一两分钟,太碎会让每次调用重复付固定开销
const MIN_SEG_SEC: u64 = 6 * 60;
/// 段的上限:超过就再切,保证单次调用只看 10-20 分钟原文
const MAX_SEG_SEC: u64 = 22 * 60;
/// 窗口兜底的目标长度与强制切点
const WINDOW_SEC: u64 = 12 * 60;
const WINDOW_FORCE_SEC: u64 = 16 * 60;

/// shownotes 里解析出的一个章节标记
#[derive(Debug, Clone, PartialEq)]
pub struct ShowChapter {
    pub t: u64,
    /// 标题 + 紧随其后的小标题/要点行(只作提示,截断过)
    pub hint: String,
}

/// 一次逐章调用负责的时间段 [start, end)
#[derive(Debug, Clone, PartialEq)]
pub struct Segment {
    pub start: u64,
    pub end: u64,
    /// 落在本段内的 shownotes 章节提示;窗口兜底时为空
    pub hints: Vec<String>,
}

/// 句子的起点(秒)与说话人
#[derive(Debug, Clone, Copy)]
pub struct Mark {
    pub t: u64,
    pub spk: Option<u64>,
}

pub fn marks_of(asr: &Value) -> Vec<Mark> {
    asr.pointer("/transcripts/0/sentences")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .map(|s| Mark {
                    t: s.get("begin_time").and_then(|v| v.as_u64()).unwrap_or(0) / 1000,
                    spk: s.get("speaker_id").and_then(|v| v.as_u64()),
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 转写覆盖的总时长(末句结束时间,秒)
pub fn asr_duration(asr: &Value) -> u64 {
    asr.pointer("/transcripts/0/sentences")
        .and_then(|v| v.as_array())
        .and_then(|a| a.last())
        .and_then(|s| s.get("end_time"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0)
        / 1000
}

/// 行首时间戳 → (秒, 同行剩余文本)。接受 mm:ss 与 h:mm:ss(含 00:02:03 这种补零写法)
fn leading_ts(line: &str) -> Option<(u64, &str)> {
    let line = line.trim_start();
    let end = line
        .find(|c: char| !(c.is_ascii_digit() || c == ':'))
        .unwrap_or(line.len());
    let tok = &line[..end];
    let parts: Vec<&str> = tok.split(':').collect();
    if !(2..=3).contains(&parts.len()) || parts.iter().any(|p| p.is_empty() || p.len() > 2) {
        return None;
    }
    // 分、秒必须两位且 < 60,排除 "3:1" 这类比分/比例
    if parts[1..]
        .iter()
        .any(|p| p.len() != 2 || p.parse::<u64>().unwrap_or(99) >= 60)
    {
        return None;
    }
    let secs = parts
        .iter()
        .fold(0u64, |acc, p| acc * 60 + p.parse::<u64>().unwrap_or(0));
    Some((secs, &line[end..]))
}

/// 清掉标题前的分隔符与 HTML 残留
fn clean_title(s: &str) -> String {
    s.replace("&nbsp;", " ")
        .trim()
        .trim_start_matches(['–', '—', '-', '|', '｜', ':', '：', '·', ' '])
        .trim()
        .to_string()
}

const HINT_MAX_CHARS: usize = 160;

pub fn parse_shownotes_chapters(shownotes: &str) -> Vec<ShowChapter> {
    let lines: Vec<&str> = shownotes.lines().collect();
    let mut out: Vec<ShowChapter> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let Some((t, rest)) = leading_ts(lines[i]) else {
            i += 1;
            continue;
        };
        // 标题在同行,或在后面的行里;收集到下一个时间戳为止,作章节提示
        let mut parts: Vec<String> = Vec::new();
        let same = clean_title(rest);
        if !same.is_empty() {
            parts.push(same);
        }
        let mut j = i + 1;
        let mut ended = false;
        while j < lines.len() && leading_ts(lines[j]).is_none() {
            let l = clean_title(lines[j]);
            // 末章之后常接页脚("LINKS:"、链接、关注方式),遇到就不再往提示里收
            if l.ends_with(':') || l.ends_with('：') || l.contains("http") || l.contains("www.") {
                ended = true;
            }
            if !l.is_empty() && !ended {
                parts.push(l);
            }
            j += 1;
        }
        let mut hint = parts.join(";");
        if hint.chars().count() > HINT_MAX_CHARS {
            hint = hint.chars().take(HINT_MAX_CHARS).collect::<String>() + "…";
        }
        out.push(ShowChapter { t, hint });
        i = j;
    }
    out
}

/// shownotes 章节可信才用:单调递增、落在时长内、至少 3 个、覆盖到后半程
fn usable_chapters(chs: Vec<ShowChapter>, total: u64) -> Option<Vec<ShowChapter>> {
    let mut v: Vec<ShowChapter> = Vec::new();
    for c in chs {
        if c.t >= total {
            continue;
        }
        if v.last().is_some_and(|l| c.t <= l.t) {
            // 乱序说明解析到的不是章节表(比如正文里的时间),整体放弃
            return None;
        }
        v.push(c);
    }
    let last = v.last()?.t;
    (v.len() >= 3 && last * 2 >= total).then_some(v)
}

/// 句首对齐:>= target 的第一个句子起点;没有就原样
fn snap(marks: &[Mark], target: u64) -> u64 {
    marks
        .iter()
        .map(|m| m.t)
        .find(|&t| t >= target)
        .unwrap_or(target)
}

/// 超长段按等长子窗再切(子窗继承同样的提示)
fn split_long(seg: Segment, marks: &[Mark]) -> Vec<Segment> {
    let span = seg.end - seg.start;
    if span <= MAX_SEG_SEC {
        return vec![seg];
    }
    let n = span.div_ceil(15 * 60).max(2);
    let mut bounds = vec![seg.start];
    for k in 1..n {
        let b = snap(marks, seg.start + span * k / n);
        if b > *bounds.last().unwrap() && b < seg.end {
            bounds.push(b);
        }
    }
    bounds.push(seg.end);
    bounds
        .windows(2)
        .map(|w| Segment {
            start: w[0],
            end: w[1],
            hints: seg.hints.clone(),
        })
        .collect()
}

/// 把过短的段并进前一段(首段并进后一段)
fn merge_short(segs: Vec<Segment>) -> Vec<Segment> {
    let mut out: Vec<Segment> = Vec::new();
    for s in segs {
        match out.last_mut() {
            Some(prev) if prev.end - prev.start < MIN_SEG_SEC => {
                prev.end = s.end;
                prev.hints.extend(s.hints);
            }
            _ => out.push(s),
        }
    }
    // 尾段太短:并进前一段
    if out.len() >= 2 && out.last().is_some_and(|l| l.end - l.start < MIN_SEG_SEC) {
        let last = out.pop().unwrap();
        let prev = out.last_mut().unwrap();
        prev.end = last.end;
        prev.hints.extend(last.hints);
    }
    out
}

fn from_shownotes(chs: &[ShowChapter], marks: &[Mark], total: u64) -> Vec<Segment> {
    let mut segs: Vec<Segment> = Vec::new();
    for (i, c) in chs.iter().enumerate() {
        // 首章从 0 开始,把开场并进来
        let start = if i == 0 { 0 } else { c.t };
        let end = chs.get(i + 1).map(|n| n.t).unwrap_or(total);
        segs.push(Segment {
            start,
            end,
            hints: if c.hint.is_empty() {
                vec![]
            } else {
                vec![c.hint.clone()]
            },
        });
    }
    merge_short(segs)
        .into_iter()
        .flat_map(|s| split_long(s, marks))
        .collect()
}

fn by_windows(marks: &[Mark], total: u64) -> Vec<Segment> {
    let mut bounds = vec![0u64];
    let mut prev_spk: Option<u64> = None;
    for m in marks {
        let start = *bounds.last().unwrap();
        let el = m.t.saturating_sub(start);
        let turn = prev_spk.is_some() && m.spk != prev_spk;
        if (el >= WINDOW_SEC && turn) || el >= WINDOW_FORCE_SEC {
            bounds.push(m.t);
        }
        prev_spk = m.spk;
    }
    bounds.push(total);
    bounds.dedup();
    let segs = bounds
        .windows(2)
        .filter(|w| w[1] > w[0])
        .map(|w| Segment {
            start: w[0],
            end: w[1],
            hints: vec![],
        })
        .collect();
    merge_short(segs)
}

/// 切章主入口:短节目返回空(走整期单次生成)
pub fn plan(shownotes: &str, asr: &Value) -> Vec<Segment> {
    let total = asr_duration(asr);
    if total < MIN_CHAPTERED_SEC {
        return vec![];
    }
    let marks = marks_of(asr);
    let segs = match usable_chapters(parse_shownotes_chapters(shownotes), total) {
        Some(chs) => from_shownotes(&chs, &marks, total),
        None => by_windows(&marks, total),
    };
    if segs.len() < 2 {
        return vec![];
    }
    segs
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn asr_with(sents: &[(u64, u64)], end: u64) -> Value {
        let mut v: Vec<Value> = sents
            .iter()
            .map(|&(t, spk)| json!({"begin_time": t * 1000, "end_time": t * 1000 + 5000, "speaker_id": spk, "text": "x"}))
            .collect();
        if let Some(last) = v.last_mut() {
            last["end_time"] = json!(end * 1000);
        }
        json!({"transcripts": [{"sentences": v}]})
    }

    #[test]
    fn parses_timestamp_lines_with_titles_on_next_line() {
        let s = "OUTLINE:\n\n00:02:03\n\n 蚂蚁灵波的缘起\n\n从字节跳动到蚂蚁研究院\n\n01:07:29\n\n 数据没有scale up是最大卡点\n";
        let c = parse_shownotes_chapters(s);
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].t, 123);
        assert_eq!(c[0].hint, "蚂蚁灵波的缘起;从字节跳动到蚂蚁研究院");
        assert_eq!(c[1].t, 4049);
    }

    #[test]
    fn parses_same_line_titles_and_strips_dashes() {
        let c =
            parse_shownotes_chapters("00:00\n – Cold Open&nbsp;\n01:05 – Intro\n1:00:36\nAGI 展望");
        assert_eq!(c.iter().map(|x| x.t).collect::<Vec<_>>(), vec![0, 65, 3636]);
        assert_eq!(c[0].hint, "Cold Open");
        assert_eq!(c[1].hint, "Intro");
    }

    #[test]
    fn hint_stops_at_footer() {
        let c = parse_shownotes_chapters(
            "3:00:00\n模型竞争不是鱿鱼游戏\n\nLINKS：\n我们的播客在\n小宇宙",
        );
        assert_eq!(c[0].hint, "模型竞争不是鱿鱼游戏");
    }

    #[test]
    fn ignores_non_timestamps() {
        assert!(parse_shownotes_chapters("比分 3:1\n比例 16:9 很常见\n时间 12:345").is_empty());
        assert!(leading_ts("3:1").is_none());
        assert!(leading_ts("12:60").is_none());
    }

    #[test]
    fn short_episode_is_not_chaptered() {
        let asr = asr_with(&[(0, 0), (600, 1)], 15 * 60);
        assert!(plan("00:00 a\n05:00 b\n10:00 c", &asr).is_empty());
    }

    #[test]
    fn shownotes_chapters_merge_short_and_split_long() {
        // 90 分钟:0/2/4 分钟三个碎章应并成一段;20→50、50→90 超长应再切
        let sents: Vec<(u64, u64)> = (0..1080).map(|i| (i * 5, i % 2)).collect();
        let asr = asr_with(&sents, 5400);
        let notes = "00:00 开场\n02:00 甲\n04:00 乙\n20:00 丙\n50:00 丁";
        let segs = plan(notes, &asr);
        assert_eq!(segs[0].start, 0);
        assert_eq!(segs[0].end, 1200);
        assert_eq!(segs[0].hints, vec!["开场", "甲", "乙"]);
        assert_eq!(segs.len(), 6, "{segs:?}");
        assert_eq!(segs[1].hints, vec!["丙"]);
        assert_eq!(segs.last().unwrap().end, 5400);
        for w in segs.windows(2) {
            assert_eq!(w[0].end, w[1].start);
        }
        for s in &segs {
            assert!(s.end - s.start <= MAX_SEG_SEC, "{s:?}");
            assert!(s.end - s.start >= MIN_SEG_SEC, "{s:?}");
        }
    }

    #[test]
    fn falls_back_to_windows_without_usable_shownotes() {
        // 45 分钟,每 30 秒换人
        let sents: Vec<(u64, u64)> = (0..90).map(|i| (i * 30, i % 2)).collect();
        let asr = asr_with(&sents, 2700);
        let segs = plan("没有时间戳的 shownotes", &asr);
        assert_eq!(segs.len(), 4, "{segs:?}");
        assert_eq!(segs[0].start, 0);
        assert_eq!(segs.last().unwrap().end, 2700);
        assert!(segs.iter().all(|s| s.hints.is_empty()));
    }

    #[test]
    fn out_of_order_shownotes_times_are_rejected() {
        let sents: Vec<(u64, u64)> = (0..90).map(|i| (i * 30, i % 2)).collect();
        let asr = asr_with(&sents, 2700);
        let segs = plan("10:00 a\n05:00 b\n20:00 c\n30:00 d", &asr);
        assert!(
            segs.iter().all(|s| s.hints.is_empty()),
            "应走窗口兜底: {segs:?}"
        );
    }
}
