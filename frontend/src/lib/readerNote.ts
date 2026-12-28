/**
 * 语料的出处与编者注是给核对者写的,里面夹着仓库路径、字段名、函数名(`docs/lore-verification/…`、
 * `payload.fungibility_class`、`_route_greek`)。读者用不上,界面上不显示这些句子(用户 2026-12-29)。
 *
 * 在显示层去掉,不改种子数据:`source` / `source_notes` 一改,`seed_mythology --update` 就给条文升一版,
 * 而条文本身没有变。库里的原注照旧完整。
 *
 * 按句去:一句里有开发者记号就整句不要。首句就是的,后面的句子多半接着它说(「That method reads …」),
 * 整条不要。返回空串 = 这一条没有给读者看的内容。
 */
const DEV = /docs\/|\.(?:py|md)\b|\bpayload\b|source_notes|transcription_gap|`|\b[A-Z][a-z]+[A-Z]\w+|\b[a-z]+_[a-z_]+|\btests?\/|\bcommand\b/;

/** 句末:中文句号,或西文 .!? 后面跟空格与大写 / 引号。「Inf. XI.79」「Moralia in Job XXXI」这类缩写不断。 */
const SENTENCE_END = /(?<=[。！？][」』）]?)(?![」』）])|(?<=[.!?]['"’”)]?)(?<!\b(?:Inf|Purg|Par|Od|Il|c|St|vv?|cf|Rep|Grg)\.)\s+(?=[A-Z'"‘“「_`]|docs\/|\w+\.py)/;

export function readerNote(note: string): string {
  // 括号里只是一句「见某文件」的,去掉括号,留下这一句;「記在 / 在 … 標明」这种半句同样只去半句。
  const text = note
    .replace(/（見 docs\/[^）]*）/g, "")
    .replace(/並在 source_notes 標明/g, "")
    .replace(/，(?:記在|在|故同記在) ?payload\.\w+(?: 記明|，effect 作 no_demerit)?/g, "")
    .replace(/，故 money_rate [^。]*/g, "")
    .replace(/, quoted in \S+\.md §\d+(?:\.\d+)*/g, "")
    .replace(/ AND IS RECORDED PER ARTICLE IN payload\['attestation'\]/g, "");
  const sentences = text.split(SENTENCE_END).filter((s) => s.trim());
  if (!sentences.length || DEV.test(sentences[0])) return "";
  return sentences.filter((s) => !DEV.test(s)).join(/[。！？]/.test(text) ? "" : " ").trim();
}
