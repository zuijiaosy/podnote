// summarize — 转写稿 → 笔记 JSON(移植自 src/summarize.mjs)
// LLM 调用走 llm::stream_chat(三协议);LLM 偶发噪声 token,自动重试一次
//
// 两条路径:
// - 单次生成:短节目(< 20 分钟)与会议录音,整期转写一次喂给 prompts/note.md / meeting.md
// - 分章生成:长播客。一次调用吃 7-8 万字时,模型会把输出摊薄成十来条、中后段整块丢失;
//   所以先切章(chapters::plan,纯规则)→ 识别说话人 → 逐章并发写细 → 汇总(tldr/金句/问题)
use anyhow::{bail, Result};
use futures_util::stream::{self, StreamExt};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::asr;
use super::chapters::{self, Segment};
use super::llm::{self, user_message};
use super::note::{
    self, parse_json, parse_note, to_anyhow, Chapter, Note, ParseError, Point, Quote, Resource,
};
use super::resolve::EpisodeMeta;

pub use super::llm::LlmConfig;

/// prompt 唯一真源:仓库根 prompts/*.md
const PROMPT_TEMPLATE: &str = include_str!("../../../../prompts/note.md");
const MEETING_TEMPLATE: &str = include_str!("../../../../prompts/meeting.md");
const SPEAKERS_TEMPLATE: &str = include_str!("../../../../prompts/speakers.md");
const CHAPTER_TEMPLATE: &str = include_str!("../../../../prompts/chapter.md");
const SYNTHESIS_TEMPLATE: &str = include_str!("../../../../prompts/synthesis.md");
const SYSTEM_PROMPT: &str =
    "你是播客笔记助手,无论节目是什么语言,笔记一律用中文书写(专有名词保留原文)。只输出一个合法的 JSON 对象,不要 Markdown 代码块,不要任何前言后语。";
const MEETING_SYSTEM: &str =
    "你是会议纪要助手,无论会议是什么语言,纪要一律用中文书写(专有名词保留原文)。只输出一个合法的 JSON 对象,不要 Markdown 代码块,不要任何前言后语。";
const MAX_TRIES: usize = 2;
/// 逐章调用的并发数:墙钟时间接近单章,又不至于撞网关限流
const CHAPTER_CONCURRENCY: usize = 4;
/// 说话人识别看开场多久
const OPENING_SEC: f64 = 6.0 * 60.0;

/// 内容类型:决定用哪套 prompt(会议纪要要结论与行动项,播客笔记要观点与金句)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Podcast,
    Meeting,
}

fn or_none(s: &str) -> &str {
    if s.trim().is_empty() {
        "(无)"
    } else {
        s
    }
}

fn fmt_ts(sec: u64) -> String {
    let (h, m, s) = (sec / 3600, (sec % 3600) / 60, sec % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m:02}:{s:02}")
    }
}

fn fmt_duration(sec: Option<u64>) -> String {
    match sec {
        Some(s) if s > 0 => format!("约 {} 分钟", s.div_ceil(60)),
        _ => "未知".into(),
    }
}

pub fn build_prompt(meta: &EpisodeMeta, timed_text: &str, glossary: &str) -> String {
    build_prompt_kind(Kind::Podcast, meta, timed_text, glossary)
}

pub fn build_prompt_kind(
    kind: Kind,
    meta: &EpisodeMeta,
    timed_text: &str,
    glossary: &str,
) -> String {
    let template = match kind {
        Kind::Podcast => PROMPT_TEMPLATE,
        Kind::Meeting => MEETING_TEMPLATE,
    };
    template
        .replace("{{title}}", &meta.title)
        .replace("{{podcast}}", &meta.podcast)
        .replace("{{duration}}", &fmt_duration(meta.duration))
        .replace("{{shownotes}}", or_none(&meta.shownotes))
        .replace("{{glossary}}", or_none(glossary))
        .replace("{{transcript}}", timed_text)
}

/// 进度回调:给前端的一行读数(单次生成是累计字数;分章生成带章节进度)
pub type Progress<'a> = &'a (dyn Fn(&str) + Send + Sync);

pub async fn summarize(
    client: &reqwest::Client,
    cfg: &LlmConfig,
    kind: Kind,
    meta: &EpisodeMeta,
    asr_result: &Value,
    glossary: &str,
    progress: Progress<'_>,
) -> Result<Note> {
    if cfg.api_key.is_empty() {
        bail!("缺少 LLM API Key");
    }
    // 页面拿不到时长(本地录音)时用转写时长补上,prompt 按时长定要点密度
    let mut meta = meta.clone();
    if meta.duration.is_none() {
        meta.duration = Some(chapters::asr_duration(asr_result)).filter(|&d| d > 0);
    }
    if kind == Kind::Podcast {
        let segs = chapters::plan(&meta.shownotes, asr_result);
        if !segs.is_empty() {
            return summarize_chaptered(client, cfg, &meta, asr_result, glossary, &segs, progress)
                .await;
        }
    }
    let system = match kind {
        Kind::Podcast => SYSTEM_PROMPT,
        Kind::Meeting => MEETING_SYSTEM,
    };
    let prompt = build_prompt_kind(kind, &meta, &asr::to_timed_text(asr_result), glossary);
    let chars = AtomicUsize::new(0);
    let on_delta = |d: &str| {
        let n = chars.fetch_add(d.chars().count(), Ordering::Relaxed) + d.chars().count();
        progress(&format!("{n} 字"));
    };
    retry(|| async {
        let out =
            llm::stream_chat(client, cfg, system, &[user_message(&prompt)], &on_delta).await?;
        parse_note(&out).map_err(to_anyhow)
    })
    .await
}

/// 偶发噪声 token / 截断:同一请求重试一次
async fn retry<T, F, Fut>(mut f: F) -> Result<T>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T>>,
{
    let mut last_err = None;
    for _ in 0..MAX_TRIES {
        match f().await {
            Ok(v) => return Ok(v),
            Err(e) => last_err = Some(e),
        }
    }
    Err(last_err.unwrap())
}

async fn call_json<T: serde::de::DeserializeOwned>(
    client: &reqwest::Client,
    cfg: &LlmConfig,
    prompt: &str,
    on_delta: &(dyn Fn(&str) + Send + Sync),
) -> Result<T> {
    retry(|| async {
        let out = llm::stream_chat(
            client,
            cfg,
            SYSTEM_PROMPT,
            &[user_message(prompt)],
            on_delta,
        )
        .await?;
        parse_json::<T>(&out).map_err(to_anyhow)
    })
    .await
}

// ---------- 分章生成 ----------

#[derive(Deserialize)]
struct SpeakersOut {
    #[serde(default)]
    speakers: BTreeMap<String, String>,
}

#[derive(Deserialize)]
struct ChapterOut {
    #[serde(default)]
    title: String,
    points: Vec<Point>,
    #[serde(default)]
    quotes: Vec<Quote>,
    #[serde(default)]
    resources: Vec<Resource>,
}

#[derive(Deserialize)]
struct SynthesisOut {
    tldr: String,
    #[serde(default)]
    quote_ids: Vec<String>,
    #[serde(default)]
    questions: Vec<String>,
}

/// 说话人识别的输入:开场 + 每个标签在开场之后的前几句发言
pub fn speaker_samples(asr_result: &Value) -> (String, String) {
    let opening = asr::to_timed_text_window(asr_result, None, Some(OPENING_SEC));
    let later = asr::to_timed_text_window(asr_result, Some(OPENING_SEC), None);
    let mut per: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for line in later.lines() {
        // 行格式 [ts] S1: 内容
        let Some(label) = line.split("] ").nth(1).and_then(|r| r.split(':').next()) else {
            continue;
        };
        let v = per.entry(label.to_string()).or_default();
        if v.len() < 3 && line.chars().count() > 20 {
            v.push(line.chars().take(140).collect());
        }
    }
    let samples = per
        .into_iter()
        .map(|(k, v)| format!("{k}:\n{}", v.join("\n")))
        .collect::<Vec<_>>()
        .join("\n\n");
    (opening, samples)
}

fn speakers_text(speakers: &BTreeMap<String, String>) -> String {
    if speakers.is_empty() {
        return "(没有可靠映射,who 一律写\"主播\")".into();
    }
    speakers
        .iter()
        .map(|(k, v)| format!("{k} = {v}"))
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn build_chapter_prompt(
    meta: &EpisodeMeta,
    glossary: &str,
    speakers: &BTreeMap<String, String>,
    seg: &Segment,
    index: usize,
    total: usize,
    transcript: &str,
) -> String {
    let minutes = (seg.end - seg.start).div_ceil(60).max(1);
    let (lo, hi) = ((minutes / 6).max(1), (minutes / 3).max(2));
    let hints = if seg.hints.is_empty() {
        "(无)".to_string()
    } else {
        seg.hints.join(" / ")
    };
    CHAPTER_TEMPLATE
        .replace("{{podcast}}", &meta.podcast)
        .replace("{{title}}", &meta.title)
        .replace("{{index}}", &index.to_string())
        .replace("{{total}}", &total.to_string())
        .replace(
            "{{range}}",
            &format!("{}–{}", fmt_ts(seg.start), fmt_ts(seg.end)),
        )
        .replace("{{minutes}}", &minutes.to_string())
        .replace("{{hints}}", &hints)
        .replace("{{shownotes}}", or_none(&meta.shownotes))
        .replace("{{glossary}}", or_none(glossary))
        .replace("{{speakers}}", &speakers_text(speakers))
        .replace(
            "{{point_hint}}",
            &format!("本章约 {minutes} 分钟,一般 {lo}-{hi} 条"),
        )
        .replace("{{transcript}}", transcript)
}

/// 汇总 prompt 的两块输入:各章笔记全文 + 编号候选原话
fn synthesis_inputs(chapters: &[(Segment, ChapterOut)]) -> (String, Vec<Quote>, String) {
    let mut ch_text = Vec::new();
    let mut cands: Vec<Quote> = Vec::new();
    for (i, (seg, c)) in chapters.iter().enumerate() {
        let mut s = format!("## 第 {} 章 [{}] {}", i + 1, fmt_ts(seg.start), c.title);
        for p in &c.points {
            let who = p.who.as_deref().unwrap_or("主播");
            let q =
                p.q.as_deref()
                    .map(|q| format!("(问:{q})"))
                    .unwrap_or_default();
            s.push_str(&format!("\n- [{}] {who}:{}{q} —— {}", p.ts, p.h, p.body));
        }
        ch_text.push(s);
        cands.extend(c.quotes.iter().cloned());
    }
    let q_text = cands
        .iter()
        .enumerate()
        .map(|(i, q)| {
            format!(
                "Q{} [{}] {}:{}",
                i + 1,
                q.ts,
                q.who.as_deref().unwrap_or("主播"),
                q.text
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    (ch_text.join("\n\n"), cands, q_text)
}

/// 资源按名字去重(大小写与空白不敏感),保留首次出现的说明
fn dedup_resources(all: Vec<Resource>) -> Vec<Resource> {
    let mut seen = std::collections::HashSet::new();
    all.into_iter()
        .filter(|r| seen.insert(r.name.trim().to_lowercase()))
        .collect()
}

async fn summarize_chaptered(
    client: &reqwest::Client,
    cfg: &LlmConfig,
    meta: &EpisodeMeta,
    asr_result: &Value,
    glossary: &str,
    segs: &[Segment],
    progress: Progress<'_>,
) -> Result<Note> {
    let total = segs.len();

    // 1) 说话人:失败不致命,退回"主播"
    progress(&format!("识别说话人 · 共 {total} 章"));
    let (opening, samples) = speaker_samples(asr_result);
    let sp_prompt = SPEAKERS_TEMPLATE
        .replace("{{podcast}}", &meta.podcast)
        .replace("{{title}}", &meta.title)
        .replace("{{shownotes}}", or_none(&meta.shownotes))
        .replace("{{opening}}", &opening)
        .replace("{{samples}}", or_none(&samples));
    let speakers = call_json::<SpeakersOut>(client, cfg, &sp_prompt, &|_| {})
        .await
        .map(|s| s.speakers)
        .unwrap_or_default();

    // 2) 逐章并发
    let chars = AtomicUsize::new(0);
    let done = AtomicUsize::new(0);
    let report = |c: usize| {
        progress(&format!(
            "第 {}/{total} 章 · {c} 字",
            done.load(Ordering::Relaxed)
        ));
    };
    report(0);
    let results: Vec<(usize, Result<ChapterOut>)> = stream::iter(segs.iter().cloned().enumerate())
        .map(|(i, seg)| {
            let speakers = &speakers;
            let chars = &chars;
            let done = &done;
            let report = &report;
            async move {
                let transcript = asr::to_timed_text_window(
                    asr_result,
                    Some(seg.start as f64),
                    // 端点包含:下一章起点的句子归下一章
                    Some(seg.end as f64 - 0.001),
                );
                let prompt =
                    build_chapter_prompt(meta, glossary, speakers, &seg, i + 1, total, &transcript);
                let on_delta = |d: &str| {
                    let n =
                        chars.fetch_add(d.chars().count(), Ordering::Relaxed) + d.chars().count();
                    report(n);
                };
                let r = call_json::<ChapterOut>(client, cfg, &prompt, &on_delta).await;
                done.fetch_add(1, Ordering::Relaxed);
                report(chars.load(Ordering::Relaxed));
                (i, r)
            }
        })
        .buffer_unordered(CHAPTER_CONCURRENCY)
        .collect()
        .await;

    let mut outs: Vec<Option<ChapterOut>> = (0..total).map(|_| None).collect();
    for (i, r) in results {
        match r {
            Ok(c) => outs[i] = Some(c),
            Err(e) => {
                // 保留原始输出(落盘调 prompt 用),消息里带上是哪一章
                let raw = note::raw_of(&e).unwrap_or_default().to_string();
                return Err(to_anyhow(ParseError {
                    message: format!("第 {}/{total} 章生成失败: {e}", i + 1),
                    raw,
                }));
            }
        }
    }
    let chapters: Vec<(Segment, ChapterOut)> = segs
        .iter()
        .cloned()
        .zip(outs.into_iter().map(|o| o.unwrap()))
        .collect();

    // 3) 汇总:tldr / 挑金句 / 问题
    progress(&format!("汇总全期 · {total} 章"));
    let (ch_text, cands, q_text) = synthesis_inputs(&chapters);
    let syn_prompt = SYNTHESIS_TEMPLATE
        .replace("{{podcast}}", &meta.podcast)
        .replace("{{title}}", &meta.title)
        .replace("{{chapters}}", &ch_text)
        .replace("{{quotes}}", or_none(&q_text));
    let syn = call_json::<SynthesisOut>(client, cfg, &syn_prompt, &|_| {}).await?;

    Ok(assemble(chapters, speakers, syn, cands))
}

fn assemble(
    chapters: Vec<(Segment, ChapterOut)>,
    speakers: BTreeMap<String, String>,
    syn: SynthesisOut,
    cands: Vec<Quote>,
) -> Note {
    // 金句只认候选编号:时间戳与原文来自逐章输出,汇总调用编不出新的
    let mut picked = std::collections::BTreeSet::new();
    for id in &syn.quote_ids {
        if let Some(n) = id
            .trim()
            .trim_start_matches(['Q', 'q'])
            .parse::<usize>()
            .ok()
        {
            if (1..=cands.len()).contains(&n) {
                picked.insert(n - 1);
            }
        }
    }
    let quotes = if picked.is_empty() {
        cands.iter().take(5).cloned().collect()
    } else {
        picked.into_iter().map(|i| cands[i].clone()).collect()
    };
    let mut points = Vec::new();
    let mut resources = Vec::new();
    let mut chs = Vec::new();
    for (i, (seg, c)) in chapters.into_iter().enumerate() {
        let title = if !c.title.trim().is_empty() {
            c.title.trim().to_string()
        } else if let Some(h) = seg.hints.first() {
            h.split(';').next().unwrap_or(h).to_string()
        } else {
            format!("第 {} 章", i + 1)
        };
        chs.push(Chapter {
            ts: fmt_ts(seg.start),
            t: seg.start,
            title,
        });
        points.extend(c.points);
        resources.extend(c.resources);
    }
    let mut note = Note {
        speakers,
        tldr: syn.tldr,
        points,
        quotes,
        resources: dedup_resources(resources),
        questions: syn.questions,
        decisions: vec![],
        actions: vec![],
        chapters: chs,
    };
    note::finalize(&mut note);
    note
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn meta() -> EpisodeMeta {
        EpisodeMeta {
            url: "u".into(),
            audio_url: "a".into(),
            title: "标题X".into(),
            podcast: "节目Y".into(),
            shownotes: String::new(),
            duration: Some(3000),
            pub_date: None,
        }
    }

    #[test]
    fn prompt_template_has_placeholders_filled() {
        let mut m = meta();
        m.duration = None;
        let p = build_prompt(&m, "[00:01] S1: 你好", "");
        assert!(p.contains("标题X"));
        assert!(p.contains("节目Y"));
        assert!(p.contains("(无)"));
        assert!(p.contains("节目时长: 未知"));
        assert!(p.contains("[00:01] S1: 你好"));
        assert!(!p.contains("{{"));
        assert!(!p.contains("4-12"), "要点数量锚点已去掉");
    }

    #[test]
    fn prompt_injects_glossary_and_duration() {
        let p = build_prompt(&meta(), "x", "面筋 → 面基\nNo Players → No Priors");
        assert!(p.contains("面筋 → 面基"));
        assert!(p.contains("No Players → No Priors"));
        assert!(p.contains("约 50 分钟"));
        assert!(!p.contains("{{glossary}}"));
    }

    #[test]
    fn meeting_prompt_fills_placeholders() {
        let meta = EpisodeMeta {
            url: "/tmp/rec.m4a".into(),
            audio_url: String::new(),
            title: "产品周会".into(),
            podcast: "会议".into(),
            shownotes: "参会:张三、李四;议程:发版计划".into(),
            duration: None,
            pub_date: None,
        };
        let p = build_prompt_kind(Kind::Meeting, &meta, "[00:01] S1: 开始吧", "错词 → 正词");
        assert!(p.contains("产品周会"));
        assert!(p.contains("参会:张三、李四"));
        assert!(p.contains("错词 → 正词"));
        assert!(p.contains("[00:01] S1: 开始吧"));
        assert!(p.contains("decisions"));
        assert!(p.contains("actions"));
        assert!(!p.contains("{{"));
    }

    #[test]
    fn chapter_prompt_fills_everything() {
        let seg = Segment {
            start: 3600,
            end: 4500,
            hints: vec!["芯片之战".into()],
        };
        let sp: BTreeMap<String, String> = [("S1".to_string(), "张小珺".to_string())].into();
        let p = build_chapter_prompt(&meta(), "", &sp, &seg, 3, 8, "[1:00:05] S1: 问");
        assert!(p.contains("第 3 章 / 共 8 章"));
        assert!(p.contains("1:00:00–1:15:00"));
        assert!(p.contains("约 15 分钟"));
        assert!(p.contains("一般 2-5 条"));
        assert!(p.contains("芯片之战"));
        assert!(p.contains("S1 = 张小珺"));
        assert!(p.contains("[1:00:05] S1: 问"));
        assert!(!p.contains("{{"), "{p}");
        let p2 = build_chapter_prompt(&meta(), "", &BTreeMap::new(), &seg, 1, 2, "");
        assert!(p2.contains("who 一律写\"主播\""));
    }

    #[test]
    fn speaker_samples_skip_opening_and_cap_per_label() {
        let sents: Vec<Value> = (0..40)
            .map(|i| {
                json!({"begin_time": i * 30_000, "end_time": i * 30_000 + 1000,
                "speaker_id": i % 2, "text": format!("第{i}句,这是一句足够长的发言内容用来做样本")})
            })
            .collect();
        let asr = json!({"transcripts": [{"sentences": sents}]});
        let (opening, samples) = speaker_samples(&asr);
        assert!(opening.contains("第0句") && !opening.contains("第13句"));
        assert_eq!(samples.matches("S1: ").count(), 3);
        assert_eq!(samples.matches("S2: ").count(), 3);
        assert!(!samples.contains("第0句"));
    }

    fn pt(ts: &str, h: &str) -> Point {
        Point {
            ts: ts.into(),
            t: 0,
            who: Some("甲".into()),
            q: None,
            h: h.into(),
            body: "b".into(),
        }
    }
    fn qt(ts: &str, text: &str) -> Quote {
        Quote {
            ts: ts.into(),
            t: 0,
            who: None,
            text: text.into(),
        }
    }

    #[test]
    fn assemble_picks_only_candidate_quotes_sorts_and_dedups() {
        let s1 = Segment {
            start: 0,
            end: 600,
            hints: vec!["开场;细节".into()],
        };
        let s2 = Segment {
            start: 600,
            end: 1300,
            hints: vec![],
        };
        let c1 = ChapterOut {
            title: String::new(),
            points: vec![pt("05:00", "b"), pt("01:00", "a")],
            quotes: vec![qt("02:00", "甲说")],
            resources: vec![Resource {
                name: "Cosmos".into(),
                note: "一".into(),
            }],
        };
        let c2 = ChapterOut {
            title: "第二章标题".into(),
            points: vec![pt("12:00", "c")],
            quotes: vec![qt("15:00", "乙说")],
            resources: vec![Resource {
                name: " cosmos ".into(),
                note: "二".into(),
            }],
        };
        let syn = SynthesisOut {
            tldr: "总结".into(),
            quote_ids: vec!["Q2".into(), "Q9".into(), "x".into()],
            questions: vec!["问".into()],
        };
        let cands = vec![qt("02:00", "甲说"), qt("15:00", "乙说")];
        let n = assemble(vec![(s1, c1), (s2, c2)], BTreeMap::new(), syn, cands);
        assert_eq!(
            n.points.iter().map(|p| p.h.as_str()).collect::<Vec<_>>(),
            vec!["a", "b", "c"]
        );
        assert_eq!(n.points[2].t, 720);
        assert_eq!(n.quotes.len(), 1);
        assert_eq!(n.quotes[0].text, "乙说");
        assert_eq!(n.resources.len(), 1);
        assert_eq!(n.chapters[0].title, "开场");
        assert_eq!(n.chapters[1].title, "第二章标题");
        assert_eq!(n.chapters[1].ts, "10:00");
        assert_eq!(n.chapters[1].t, 600);
    }
}
