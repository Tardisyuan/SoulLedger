/**
 * @jest-environment node
 *
 * egy 语言包守着「egy 词表与命名规则」里能机械判定的那几条。
 *
 * 词表(Claude Design 定稿)的总原则是「同一概念,永远同一写法」。它统一了七处冲突
 * (否定一律 Nen、驳回 Khesef / 取消 Sehen、审批中与审判中同为 Em Wedja、Send→Hab、
 * Ma'a→Wehem Maa、密码一律 Sekhem……),并给了 462 行逐字修订表;后来追加的「审核域」一节
 * 又给了 social_moderation 71 行与 18 个审核域词根(删除一律 Fekh,Sekhem Ma 废止);再后来的
 * 「笔误 · 一词多写 · 英文残留」一节给了 39 行与 24 个词根。那 39 行里有 5 个键各出现两次
 * (每行判一处毛病),两行的修订后 egy 逐字相同 —— 是同一条修订结果,所以夹具里一键一条:
 * 34 个键,其中 2 个前几节已有同值,净增 32。第四节「一词一义收口 · Sekhem / Was / Mekher / Dbh」
 * 给了 113 行与 14 个词根:113 行里 menu_buttons.permission_mismatch_warning 出现两次且同值,
 * 所以是 112 个键;其中 19 个前几节已有(12 条「沿用」同值,7 条按转生政策改写),净增 93。
 * 第五节「设置 / 加载 / Sethety 收口」给了 35 行与 5 个词根(ROOTS_CLOSE):其中 5 个键前几节已有,净增 30。
 * 第六节「Sethet / Seshem / Pert 收口」(末轮)给了 74 行与 12 个词根(ROOTS_FINAL):其中 1 个键前几节已有
 * (soul_accounts.reveal.failed,回填为 Nen Maa),净增 73。
 * 第七节「「失败」写法与零星收口」给了 30 行与 4 个词根(ROOTS_LATE):其中 12 个键前几节已有(Nen Kheper 叠用去除),
 * 净增 18。
 * 定稿同时把后定的值**回填**到早先各节的行里,所以全表十节 824 行、779 个键,每个键全表只有一个值。
 * 夹具现为 778 个键:`judgment.queue.skew_discarded` 随审判队列撤回窗口一起删除(2026-09-25),
 * 包里已无此键,夹具同步删去那一行;定稿全表本身未改。
 * 2026-09-30 再减 4 个到 774:规范 v2 撤掉用户自选强调色,settings.accent_color / apply /
 * accent_hex_invalid / accent_hex_too_dark 连同 settings.colors 一起从三份包里删除。
 * 2026-09-30 再减 3 个到 771:v2 立柱取代侧栏,导航模式(经典 / 紧凑)的 settings.nav_mode / classic_desc /
 * compact_desc 已无代码读,从三份包里删除。
 * 2026-10-23 再减 19 个到 752:灵魂端的 soul_app.common.language、login.submitting / required / verifying、
 * change_password.too_short / mismatch / new_hint、tabs.past_lives、life.title / civilization / state /
 * record_count / record_count_short、applications.title / created_at、detail.status / desired_form / appeal_round,
 * 与 web 的 menu_buttons.gates_note,已无代码读,从三份包里删除。
 * 第十节「egy 旧词审定 · 277 个」没有逐键修订表,只给了义项与替换规则(ROOTS_TEN / PROPER_NAMES / ABOLISHED_TEN_WORDS);
 * 按规则改包时有 38 个夹具键的旧值含被换掉的旧词,夹具里这 38 条随包回填为新值,键数不变。
 * 第十一节「第二轮复核」同样只给义项(ROOTS_ELEVEN、En 与 -I 进小词、Asura 进专名、Per Aa 废止、功德写 Nefer);
 * 夹具里有 4 条随包回填(enqueue_failed、errors.section 与两条 Per Aa),键数不变。
 * 第十二节「36 词逐键审定」给了逐键写法(约五十键)与 ROOTS_TWELVE;夹具里 7 条随包回填,键数不变;旧账清单只剩 Her、Ma(escalate_reason_placeholder 未改,见废止名单注释)。
 * 第十三节「Unemu 误用 · 42 键」给了逐键写法,并定 Hemsu 只作「系统」(判官 Sab Wedja);夹具无回填。
 * 第十四节给了逐键写法(法庭 Wesekhet、席 Sab、开始 / 执行审判 Tepy / Iri Wedja、租户 Per、功过格 Sesh Nefer Isfet、
 * 由 / 被 In,En 只作属格);夹具里 5 条随包回填,键数不变;旧账清单清空。
 * 第十三节(助手管理页之后,2026-09-29):厂商名原样引用、Sedjem 作「通知」必带后置受者、「上限」写 Er Pehwy;
 * 夹具里 2 条随包回填(soul_app.settings.push_unavailable / push_denied),键数不变。
 * 第十七节「单写的 Ek · 96 键」给了逐键写法;夹具里 21 条随包回填,键数不变。
 *
 * 夹具 support/egyLexiconRevisions.json 以定稿全表为准生成,不手抄:取画布导出的 lexicon.json,
 * 按 SECTIONS 十节的行序遍历 [键, 中文, 修订后 egy, 理由],每键取首次出现的位置、写修订后 egy
 * (生成时断言同键各行值相同),`JSON.stringify(table, null, 2)` 落盘。改定稿就整份重生成。这里钉住:
 *
 * - 修订表 742 个键与包里逐字一致(键 → 修订后 egy);
 * - 无撇号、无全大写词(技术词白名单除外)、无已知英文残留;
 * - 已废止写法不再出现;
 * - 加载一律 Ini(同键中文含「加载 / 载入」);
 * - Sethet 只表技术错误、Seshem 只表推进、Pert 只在调度键里出现(第六节);
 * - 失败一律 Nen + 具体动词,Nen Kheper 只留白名单(第七节、第十二节);
 * - 服务器写 Per Hemsu(Per Aa 废止)、中文含「功」的键里 Maat 只作 Medu Maat(第十一、十二、十四节);
 * - Unemu 只表「色」、中文含「判官」的键不出现 Hemsu(第十三节);Hemsu 只在系统 / 服务器 / 队列 / 连接义的键里(第十四节);
 * - Dbh 政策:推送 / 申请类页面副题 / 点名键写全 Dbh Wehem Mesut,点名的页内键只写 Dbh(第四节);
 * - 每条的 {{占位符}} 集合与 zh-Hans 同键一致;
 * - 每词首字母大写(含小词;连字符复合词的每一段,如 Djes-Ef);
 * - 封闭词汇:每个词都在「词根 ∪ 小词 ∪ 登记表」里,登记表不含已不用的词。
 *
 * 不守什么,说清楚:
 * - 登记表只管「这个词形有没有被显式登记」,不管它是否合乎词表 —— 词根 39 + 18 + 24 + 14 + 5 + 12 + 4 + 24 + 11 + 63 + 9 + 8、
 *   小词 23 个、专名一张表,现有文案用到约三百个词形。新生词要在评审里看它在登记表 diff 里那一行。
 * - 第十节按义项替换靠同键中文判义,门禁只能查「旧词还在不在」,查不了「换成的是不是那个义项」。
 */
import { writeFileSync } from "node:fs";
import path from "node:path";

import egy from "@soulledger/core/messages/egy.json";
import en from "@soulledger/core/messages/en.json";
import zh from "@soulledger/core/messages/zh-Hans.json";

import REVISIONS from "./support/egyLexiconRevisions.json";
import VOCABULARY from "./support/egyVocabulary.json";
import OFF_LEXICON_DEBT from "./support/egyOffLexicon.json";

type Bundle = Record<string, unknown>;

function flatten(node: unknown, prefix = ""): Record<string, string> {
  if (typeof node === "string") return { [prefix]: node };
  if (!node || typeof node !== "object") return {};
  return Object.assign(
    {},
    ...Object.entries(node as Bundle).map(([k, v]) => flatten(v, prefix ? `${prefix}.${k}` : k))
  );
}

const EGY = flatten(egy);
const ZH = flatten(zh);
const EN = flatten(en);
const KEYS = Object.keys(EGY);

const placeholders = (s: string) => [...s.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]).sort();
/** 去掉占位符后的正文 —— 占位符名是代码,不是文案。 */
// 第七十一批:`packages/core` 这样的 x/y(小写路径)不是词,切词前去掉。只这一种。
// 第三十四批:路径可以更长、带连字符与扩展名(docs/lore-verification/egy-lexicon-roots.md),整段去掉。
const prose = (s: string) => s.replace(/\{\{\s*\w+\s*\}\}/g, "").replace(/\b[a-z][a-z.-]*(?:\/[a-z][a-z.-]*)+/g, "");
type Rule = (_value: string, _key: string) => boolean;
const offenders = (keys: string[], bad: Rule) =>
  keys.filter((k) => bad(EGY[k], k)).map((k) => `${k}: ${EGY[k]}`);

/** 技术词原样引用(词表「技术词不转写」):缩写与角色码。 */
const CAPS_ALLOWED = new Set(["IP", "PNG", "JPEG", "MB", "MODERATOR", "ID", "GLM", "JSON", "PDF", "CSV", "HEIC", "GBK", "UTF", "VIEWER", "III", "SENTENTIA", "SLO", "INP", "README", "HOSPITAL", "POLICE", "UTC"]); // HOSPITAL / POLICE: X-Source-System 请求头里的来源代码原样(第六十六批 death_sync.api_keys.allowed_sources_hint);README: 文件名原样(第四十七批 demo.build.contact);SLO / INP: 「系统状况」页的服务目标与 Web Vitals 指标名(第四十六批); // SENTENTIA: 欧洲判决文书的装饰标题与印文,拉丁文「判决」原样大写(v4 第五 / 六批,用户 2026-11-06 定); // III: 出处「Inf. III」(但丁《地狱篇》第三歌,第五十七批 c); // VIEWER: 用户导入模板里的角色字面值(第三十五批);HEIC / GBK / UTF(-8): 图片格式与文件编码名(第三十三批);PDF / CSV: 文件格式名(第三十一批);JSON: 权限配置文件格式名(第十六批);GLM: 智谱的模型名,平台下拉(2026-09-30)

/** 已确认改掉的英文残留。新发现一个,改掉之后加进来。 */
const ENGLISH_RESIDUE = [
  "Send", "Dismiss", "Egyptian", "Hall", "Purgatorium", "SevenArrwt", "TwentyOneSebkhet", "Heaven", "IslesOfTheBlest", "T3",
  // 第十节:地狱各圈的英文罪名改成与炼狱同一套拉丁写法,地上乐园、柏拉图的草原、查询同理。
  "Lust", "Gluttony", "Greed", "Anger", "Heresy", "Violence", "Treachery", "EarthlyParadise", "Meadow", "Query",
];

/**
 * 第十节「换掉」一节里、已从包里换净的旧词(按义项分别替换:同一个旧词按同键中文换成不同的新词)。
 * 仍有键没换的(义项第十节没给写法)留在旧账清单里,不在这里;换净一个就从旧账挪过来。
 * 星期词组里的 Ra / Ka 与厅名里的 Maaty 不在这里 —— 它们整体出现时合规,单独出现由封闭词汇拦下。
 */
// 用户 2026-11-06 决定(v4):Anpu、Shen、Wu 解除废止,改作专名(见 PROPER_NAMES 的 v4 一段)。
// 当初废止的是误用,不是词本身:Anpu 在第十节被当成「杨柳」的填充词(DY_02_YANGLIU「Yanglju Anpu」→ Yangliu,9e439339);
// Shen、Wu 在第十二节是万能填充(「Shen Medu」「Kheme Wu」「Sethet Wu」,5f38c6a6)。v4 里它们只作阿努比斯之名与申时、午时的拼音。
const ABOLISHED_TEN_WORDS = [
  "Aashu", "Aba-Ef", "Amenti", "Ami", "Amset", "An", "Aper", "Awy", "Benet", "Bu", "Dema", "Diu", "Diyu",
  "Djam", "Djed-Tep", "Djeser", "Djew", "Eremitee", "Fedu", "Fekh-Es", "Hanacht", "Herep", "Hor", "Ier", "Ii", "Im",
  "Ineb", "Ipen", "Iret", "Irtu", "Iyt", "Kefa", "Kemet-Shen", "Khefere", "Khemet", "Khemt", "Khemu", "Khen",
  "Khenty", "Khered", "Khetaw", "Maat-Benet", "Maatheru", "Maau", "Makhat", "Mdu", "Medu-Ib", "Mehi", "Men", "Meng",
  "Mes", "Meseh", "Mesi", "Mesjet", "Metru", "Nau", "Neh", "Neken", "Nemu", "Neteru", "Pedjet", "Pepi", "Pepy", "Pesy",
  "Petep", "Po", "Pu", "Qedi", "Redit", "Rekhet", "Ren-Es", "Sah", "Sebekhet", "Sedjem-Ash", "Sedjet", "Sefet",
  "Sekht", "Sema", "Semau", "Seneb", "Sepedu", "Sesep", "Sesh-Set", "Seshen", "Sesheshet", "Seshet", "Sesheta", "Seshu",
  "Sethen", "Shabu", "Sheemtet", "Sheemtet-Set", "Shems", "Sheseb", "Shesed", "Smedj", "Ta-Hemet", "Ta-U",
  "Tem", "Ten", "Twt", "Wahet", "Wedja-Medu", "Wedjen", "Wep", "Wepwy-Em-Senu", "Wetep-Heka", "Wetjes", "Wets", "Wetu",
  "Yama", "Yanglju", "Yunan",
  // 第十一节换净:同步 Kehat → Senb、发起 Abuf → Tepy Iri;第十节已定、这一轮才换净的 Neter(→ Wat Asura)、
  // Wi(→ Sedjem-I)、Setesh(error.description 整句重写)、Seped(→ Sepdet)。
  "Kehat", "Abuf", "Neter", "Wi", "Setesh", "Seped",
  // 第十二节「这一轮之后应当废止的写法」(Per Aa 是词组,单列在下面)。Hotep(「待」义)与 Rekhyu(「原因 / 方式」义)
  // 只按义项废止,整词名单表达不了义项,所以不在这里 —— 包里已无这两个词,单独出现由封闭词汇拦下。
  "Am", "Aru", "Aset", "Ahamet", "Aba", "Djewet", "Hemset", "Kheme", "Mech", "Renenu", "Ru", "Seh",
  "Senu", "Set", "Tep", "We", "Weben", "Wepet",
  // Wer 已划掉:2026-10-27 复用(用户定),义项只有「大 / 大写」,只放在被修饰的词后面(Medu Wer);「太、过于」仍是 Menmen / Aa Er。
  // Her 与 Ma 也在第十二节名单里;它们唯一的键 escalate_reason_placeholder 第十四节改写 Khet: Nen Iri Sekhet Pen
  // (第十二节给的 Khet: Seshem Sekhet Pen 撞了「Seshem 只表推进」),换净,从旧账挪来。
  "Her", "Ma",
  // 第三十三批:废止的词根(见 ROOTS_BATCH33)。Senb 另有 THREE_HEALTH_KEYS 的专门检查;Weret 本身仍在 ROOTS_FIX(Maa Weret),
  // 只有词组 Weret Maaty 废止(下面的 abolished 列表)。Wetep 只废整词,Wetep-Heka 早已在名单里。
  "Seth", "Unemu", "Ahet", "Khemen", "Wetep", "Sehen", "Sesen", "Gerh",
  // 第三十三批第二次交付(见 ROOTS_BATCH33B):受刑 Shepet(špt 是「恼怒」)→ Idryt;已读 Maakheru(过审后的称号)→ Maa-N;
  // 申诉 Nehet(nḥt 是「祈祷」)→ Sepret;层 Hesep(ḥzp 是「园圃」)→ Redu;Medew、Hems 与 Medu、Hemes 是同一个词,并掉。
  // Redu 不废:它从「份额」(→ Pesesh)改回本义「台阶、层」。Sedjem、Netjer 不废,只按义项收窄(见下面两条)。
  "Shepet", "Maakheru", "Nehet", "Hesep", "Medew", "Hems",
  // 第三十五批(见 ROOTS_BATCH35):错误 Sethet → Tehi、书信 Shemes → Shat、太频繁 Menmen → Hau、现在 Emu → Min、灯 Khabes → Teka、
  // 支出 Bek → Redi、活动 Khedu → Baku、条文 Djedu(布西里斯)→ Hep、时戳 Sepdet(天狼星)→ Tera、权限矩阵 Mesqet → Sesh Was、
  // 模板 Pet-Sesh → Senn、紧急 Hetep-N → Wer;Ates 只在「Ates Hru」(一天一封),改 Hru Neb。
  // Hetep 不废(Em Hetep 再会、Ta Hetep 福地,见「Hetep 只在」那条);Pet 不废(天),只废「类别」义的词组 Pet Sep(→ Iru Sep)。
  // Qed 第十节废止过,第三十五批复用为「主题」(qd「形貌」),从上面那行划掉。
  "Sethet", "Shemes", "Menmen", "Emu", "Khabes", "Bek", "Khedu", "Djedu", "Sepdet", "Mesqet", "Pet-Sesh", "Hetep-N", "Ates",
];
/** 整词匹配:连字符两侧也算词内,所以 Heri-Tep 里的 Tep、Kemet-Shen 里的 Kemet 都不会误中。 */
const ABOLISHED_TEN = new RegExp(`(?<![A-Za-z-])(${ABOLISHED_TEN_WORDS.join("|")})(?![A-Za-z-])`);
/**
 * 第十一节:Per Aa 是「法老」(大房子),不能表示服务器 —— 服务器一律 Per Hemsu;第十二节把宫殿义的
 * workflow.editor.court_code 改写 Wesekhet,Per Aa 于是整个废止。按两词词组查:Aa 单独出现由封闭词汇拦下
 * (第十二节:ID 写 Ren Hesb,Aa 的其余写法全部作废,包里已无 Aa)。
 */
const PER_AA = /(?<![A-Za-z-])Per Aa(?![A-Za-z-])/;

/** 第十六、十七节:Ek 只作后缀(Sesh-Ek 你的、Er-Ek 给你、Shesep-Ek 你已);单独的「你」写 Djes-Ek。 */
const BARE_EK = /(?<![A-Za-z-])Ek(?![A-Za-z])/;

/**
 * 第十一节:功 = Nefer、过 = Isfet,Maat 只作「真 / 实」与女神名。第十四节把功过格、功过台账也改写 Sesh Nefer Isfet,
 * 于是判据放宽到中文含「功」的任何键(功德、功过、成功、功能都算):这些键里 Maat 只许以「证据 Medu Maat」出现
 * (功过明细 / 功过分数与证据同句,soul_app.push.*)。
 * 引文括号〔功過格 · …〕是文献名,豁免:括号内的文字先剥掉再查。2026-09-26 实测包里没有一条 egy 值含〔〕,
 * 这一步现在不改变结果,是给将来引用典籍的文案留的。
 */
const maatOutsideEvidence = (v: string) => /\bMaat\b/.test(prose(v).replace(/〔[^〕]*〕/g, "").replace(/\bMedu Maat\b/g, ""));

/**
 * 第十三节:Unemu 只剩「色」一个义项(当时是强调色 Unemu Tepy;规范 v2 撤掉强调色后,剩「配色」一处)。它曾担的裁决 / 判(Wedja)、功过(Nefer Isfet)、
 * 余额(Sepy)、称重(Dens)等 42 键已逐键改写;第十四节把最后一键 souls.balance_withheld 改写 Sepy Imen,放行清单随之删除。
 */
const hasUnemu = (v: string) => /\bUnemu\b/.test(prose(v));
/**
 * 第三十三批:颜色改写 Iwen(jwn「颜色」;Unemu 即 wnmw「食物」,废止)。Iwen 在第十节被当成「列」的错词废止过 ——
 * 现在重新放行,但只表「色」;「列」仍是 Iwn(第二十八批),两者只差一个字母,所以下面按同键中文查义项。
 */
const hasIwen = (v: string) => /\bIwen\b/.test(prose(v));
/**
 * 第三十三批:Senb 只剩「健康」义 —— 医院 = 健康之所、账号安全 = 账号无恙、引用该设置名的提示;其余同步 / 连接一律 Demedj。
 * 第五十批(2026-11-15):官员端「我 › 账号安全」与它的邀请小字照搬灵魂端这两句(Design:「Senb Ren Aq」),同义,故放行。
 */
const THREE_HEALTH_KEYS = [
  "death_sync.api_keys.system_type.HOSPITAL", "soul_app.settings.group_security", "soul_app.bio.ask_note",
  "officer_app.me.security", "officer_app.bio_login.ask_note",
];
const hasSenb = (v: string) => /\bSenb\b/.test(prose(v));
/** 中文含「举报」、但其中的 Sedjem 是「通知」义的键(「处理结果不单独通知你」,Design 第三十三批第二次交付第 4 条)。 */
const SEDJEM_NOTIFY_IN_A_REPORT_KEY = new Set(["soul_app.circle.report.done_body"]);
/**
 * 中文里作颜色讲的「色」。角色、色情里的「色」不算 —— 只查「色」字的话,balance_withheld 的「本角色不可见」
 * 就让它漏过去了(实测),任何角色类文案都能再用 Unemu。
 */
const isColourZh = (zh: string) => /(?<!角)色(?!情)/.test(zh);

/** 第十三节:Hemsu 只作「系统」;判官写 Sab Wedja,原审判官写 Sab Wedja Tepy。 */
const hasHemsu = (v: string) => /\bHemsu\b/.test(prose(v));
/**
 * 第十四节:法庭 Wesekhet、席 Sab、开始 / 执行审判 Tepy / Iri Wedja 之后,Hemsu 只剩「系统」(含系统设置)、
 * 服务器 Per Hemsu、系统的队列 Sepu Hemsu 三义。判据是同键中文含 系统 / 服务器 / 队列 / 连接:
 * 「连接」是 soul_app.forgot_password.err_offline_title(中文只写「没有连接」,egy 写「连不上 Per Hemsu」)。
 * Design 给的「后台」没有收:2026-09-26 实测没有任何含 Hemsu 的键中文写「后台」,放进去是一条没人用过的放行。
 */
// 第三十五批(第三十四批积压的演示导览):「服务端」「接口」也是服务器义,写 Per Hemsu。
// 第四十六批:「服务目标」(SLO)的服务也是系统义,写 Hep Hemsu。
// 「服务那边」(第六十一批 E4 soul_app.data_export.failed_server):给灵魂看的「服务器」,同一义项。
/**
 * Tehi 的例外(Design 第六十一批,原文照抄):中文写成「出了问题 / 要人工处理的问题」,不含「错误」等字,
 * 义项仍是系统出错(流程异常、服务端 5xx)。
 */
const TEHI_ALLOWED = new Set(["soul_app.applications.state_note.EXCEPTION", "soul_app.data_export.failed_server"]);

const isSystemZh = (zh: string) => /系统|服务器|服务端|服务目标|服务那边|后端|接口|队列|连接/.test(zh);

/**
 * Sekhem 只表密码(第四节:它曾担设置 / 权限 / 按钮 / 选择 / 加载 / 开关 / 切换 / 状态 / 搜索九义,全部拆净)。
 * 判据是同键中文含「密码」。下面这些是密码义、但中文没写出「密码」二字(重置、改密、待交付的都是密码)——
 * 第四节把它们标为「沿用」。新增一条之前先确认它真是密码义。
 */
const SEKHEM_PASSWORD_WITHOUT_THE_WORD = new Set([
  // 第六十七批:找回密码页「之后可以自己重设」,说的是重设密码,中文省了「密码」。
  "soul_app.forgot_password.no_email_note",
  // 第三十四批:重置密码窗口里的「确认重置」「重置失败」,中文省了「密码」,重置的就是密码。
  // (第三十五批的 users.import.template_notes 已撤:第五十四批改写后中文写出了「密码」。)
  // 第五十四批:邀请落地页「再输一次」「两次输入的不一样」,说的是新密码。
  "acceptInvite.confirm_password",
  "users.reset_password.confirm",
  "users.reset_password.failed",
  "soul_accounts.credentials.reason.voided",
  "soul_accounts.credentials.actions.go_reset",
  "soul_accounts.account.pending_link",
  "soul_app.change_password.hours_left_consequence",
  "soul_app.change_password.under_hour_consequence",
  "soul_app.change_password.expired_consequence",
  // 第六十三批:重置链接的提示「再重置一次」「请联系管理员再重置一次」,中文省了「密码」,重置的就是密码。
  "users.reset_password.link_warning",
  "acceptInvite.reset_invalid_body",
]);
const hasSekhem = (v: string) => /\bSekhem\b/.test(prose(v));

/**
 * 第六节:「Pert Abuf」整个废止(它是密码的旧写法,误贴到了调度上;调度统一 Hab-Ba)。Pert 本义「出」,
 * 「杜阿特入口」写成 Duat Pert 是把入口写成了出口(→ Duat Aq)。Pert 若再出现,只许在调度键里。
 */
/**
 * 第七节:失败一律 Nen + 具体动词(登录 Nen Aq、更新 Nen Khemen、判决未通过 Nen Menkh、任务没跑成 Nen Iri……)。
 * Nen Kheper(「未成」)只留给确无具体动词可指的 —— 泛指的「失败」(「若持续失败」那一处 2026-12-28 随分诊页删掉)。
 * 不是失败义的也不用它:未结案 Nen Khetem、未了结 Nen Wetep。
 * 另一处(词表第十二节,2026-09-29):「未到阈值」—— 「到」同样找不到具体动词,Design 按本节定为 Nen Kheper Djer。
 */
const NEN_KHEPER_ALLOWED = new Set(["souls.detail.failed", "assist_admin.usage.not_reached"]);
const hasNenKheper = (v: string) => /\bNen Kheper\b/.test(prose(v));

/**
 * 第四节「Dbh 政策」(转生申请):上下文已明确时只写 Dbh,脱离上下文一律 Dbh Wehem Mesut。
 * - 脱离上下文:soul_push.* 整个命名空间(锁屏上没有页面)、页面副题(中文含「申请」的 subtitle 键)、
 *   下面 DBH_OUT_OF_CONTEXT 点名的键 —— 其中每一个 Dbh 都必须带 Wehem Mesut。
 * - 页内:DBH_IN_CONTEXT 点名的键(申请页内、本世页内的空态与错误)只写 Dbh,不许补全。
 * 页面副题要求中文含「申请」:受刑计划的「请求」也写 Dbh(Dbh Wetep),不在本政策内。
 * 后端副本 apps/soul_push/messages.py 与包逐字一致由后端测试钉住,所以这里守住包就守住了它。
 * 两份清单都反向查陈旧:点名的键不存在、或已不含 Dbh,即红。
 */
// application_open / application_approved:中文点名「转生申请」,2026-09-24 用户定为写全。
const DBH_OUT_OF_CONTEXT = new Set([
  "soul_app.errors.soul_state",
  "soul_app.errors.sentence_in_progress",
  "soul_app.errors.application_open",
  "soul_app.errors.application_approved",
]);
const DBH_IN_CONTEXT = new Set([
  "soul_app.applications.empty",
  "soul_app.applications.cannot_apply",
  "soul_app.life.no_applications",
  "soul_app.errors.cooldown",
  "soul_app.errors.appeal_used",
  "soul_app.errors.not_appealable",
]);
const hasDbh = (v: string) => /\bDbh\b/.test(prose(v));
/** 有一个 Dbh 后面没跟 Wehem Mesut。 */
const hasBareDbh = (v: string) => /\bDbh\b(?! Wehem Mesut\b)/.test(prose(v));
const isDbhOutOfContext = (k: string) =>
  k.startsWith("soul_push.") ||
  DBH_OUT_OF_CONTEXT.has(k) ||
  (/(^|[._])subtitle$/.test(k) && (ZH[k] ?? "").includes("申请"));

const isDispatchKey = (k: string) => /^dispatch\.|\.DISPATCH_|\.dispatch$/.test(k);

/**
 * 技术词原样引用(词表「技术词 cron / webhook / ms / 权限键名不转写」):每条只放行它自己的
 * 那几个记号 —— 权限键名、命令 / 方法名、时间单位、占位示例里的代码值、版本号、色值。
 * 放行按键不按词:`soul` 在示例里是分类代码,在别处就是该大写的词。
 * 修订表 742 个键里除这些技术词外**没有**大小写违例,所以不需要为修订表另设豁免。
 */
const TECHNICAL: Record<string, string[]> = {
  // 第四十六批:「系统状况」页与演示导览里原样保留的代码字面(Design 逐键核过)。
  "about.system_measured_note": ["INP"],
  "about.system_measured_source": ["PerformanceObserver"],
  "about.system_slo_source": ["docs/SLO.md"],
  "about.system_probe_source": ["Actions"],
  "about.system_good_availability": ["5xx"],
  "about.system_good_latency": ["ms"],
  "demo.build.system": ["SLO"],
  "demo.build.contact": ["README"],
  "judgment.queue.sealed": ["{n}"],
  "judgment.queue.read_only": ["judgment.execute"],
  "menus.permission_codename_placeholder": ["soul.read"],
  "menu_buttons.permission_placeholder": ["soul.create", "judgment.delete"],
  "menu_buttons.code_placeholder": ["add", "edit", "delete", "export"],
  "menus.component_placeholder": ["souls"],
  "permissions.category_placeholder": ["soul"],
  "menus.gate_permission_effect": ["get_codename"],
  "scheduler.empty.no_jobs_reason": ["setup_scheduled_tasks"],
  "scheduler.duration.ms": ["ms"],
  "scheduler.duration.s": ["s"],
  "welcome.minutes_ago": ["m"],
  "welcome.hours_ago": ["h"],
  "footer.version": ["v0.1"],
  // 「这是怎么做的」里的代码名 hooks 照原样小写(Design 第八批)。
  "demo.build.lede": ["hooks"],
  "demo.build.node.core_detail": ["hooks"],
  "ledger.copy_resource_id": ["{resource}"],
  // 第九节:搜索框提示「名字 / ID」,画布宽度门槛「≥ 1024 px」。
  "judgment.claim.search": ["ID"],
  "workflow.editor.narrow_title": ["px"],
  // 键盘上的键名:抽屉页头的快捷键提示。
  "souls.preview.hint": ["J", "K", "Esc"],
  // 审阅详情的快捷键提示(C 组 08)。
  "social_moderation.review.shortcut_move": ["J", "K"],
  // 助手管理「供应商」区块(画布 provider-platforms,2026-09-30):价目表来源名、平台名里的缩写。
  "assist_admin.provider.price_ref": ["LiteLLM"],
  "assist_admin.provider.platforms.glm": ["GLM"],
  // 流式输出(2026-10-01):键名 Esc;管理页试问那一行技术信息的秒数单位。
  "officer_assist.stop_hint": ["Esc"],
  "assist_admin.try.first_text": ["s"],
  "assist_admin.try.stopped_at": ["s"],
  "assist_admin.try.interrupted_at": ["s"],
  "assist_admin.try.switched": ["s"],
  "assist_admin.try.waited": ["s"],
  "assist_admin.usage.reason.server_error": ["5xx"],
  // 第十六批:权限配置导入导出 —— 单花括号占位符(与 zh-Hans 同形)、文件格式名、配置文件里的顶层键名。
  "permissions.config.import_title": ["{step}/3"],
  "permissions.config.import_error": ["{reason}"],
  "permissions.config.file_hint": ["JSON", "{max}"],
  "permissions.config.errors.not_json": ["JSON"],
  "permissions.config.errors.bad_structure": ["JSON", "permissions", "roles", "role_permissions", "field_permissions", "role_data_scopes"],
  // 第十七批:同一批占位符(单花括号,与 zh-Hans 同形)。
  "permissions.config.errors.too_large": ["{max}"],
  "permissions.config.overwrite.warning": ["{n}"],
  "permissions.config.overwrite.warning_own": ["{n}"],
  "permissions.config.overwrite.all_halls": ["{hall}"],
  // 第二十批:登录页的「编号不用哪五个字符」—— 字符本身(0 O 1 I L),不是 egy 词。
  "soul_app.login.bad_char_body": ["O", "I", "L"],
  // 第三十三批:单字母快捷键开关的说明,J / K 是键名。
  "shortcuts.single_keys_hint": ["J", "K"],
  // 第三十五批的 users.import.template_notes 列名放行已撤:第五十四批 Design 改写了这条,egy 不再照写列名。
  // 第四十六批:补录出身地域的标识列名,文件里照写的字面值。
  "souls.region_backfill.id_hint": ["soul_id", "soul_code"],
  "souls.region_backfill.file_codes.mixed_id_columns": ["soul_code", "soul_id"],
  // 第三十四批:耗时单位 ms 与分位 p50 / p95、演示账号名 demo_judge 照原样;单花括号占位符(与 zh-Hans 同形)。
  "officer_assist.trace.latency_value": ["ms"],
  "officer_assist.trace.latency_first": ["ms"],
  "assist_admin.usage.latency_p50": ["p50"],
  "assist_admin.usage.latency_p95": ["p95"],
  "assist_admin.usage.first_token_p50": ["p50"],
  "assist_admin.usage.first_token_p95": ["p95"],
  "audit_ask.placeholder": ["demo_judge"],
  // 第三十五批(第三十四批积压的演示导览):代码字面照原样 —— 函数名、错误码、文件路径、数据库名;甲乙两位判官写 A / B。
  "demo.tour.guard.1.body": ["scope_to_tenant"],
  "demo.txn.step1": ["A", "B"],
  "demo.txn.step2": ["A", "select_for_update"],
  "demo.txn.step3": ["A", "B"],
  "demo.txn.step4": ["B", "already_concluded"],
  "demo.txn.result_note": ["services.py", "PostgreSQL", "SQLite"],
  "demo.txn.try_body": ["B"],
  "demo.txn.try": ["B"],
  "perm_explain.needs": ["{name}"],
  "perm_explain.your_roles": ["{roles}"],
  "perm_explain.who_can": ["{roles}"],
  "perm_explain.scope_kinds": ["{kinds}"],
  "audit_ask.dropped": ["{keys}"],
  "audit_ask.model": ["{model}"],
  "audit_ask.clear_field": ["{name}"],
  "audit_ask.demo_not_recorded": ["{examples}"],
  "ai_assist.statutes.cite_selected": ["{n}"],
  "ai_assist.statutes.dropped": ["{codes}"],
  "ai_assist.statutes.model": ["{model}"],
  "ai_assist.verdict.check_unknown": ["{codes}"],
  "ai_assist.verdict.check_contrary": ["{words}"],
  "ai_assist.verdict.model": ["{model}"],
  "ai_assist.screen.score": ["{score}"],
  "ai_assist.screen.model": ["{model}"],
  // 第六十六批:请求头名、来源代码与网址协议前缀照原样(记号去掉两端标点后比对,所以 http:// 记作 http)。
  "death_sync.api_keys.allowed_sources_hint": ["X-Source-System", "HOSPITAL", "POLICE"],
};

/** 空白切出的记号去掉两端标点(括号、引号、逗号、句点……),留下可与 TECHNICAL 比对的原形。 */
const bare = (token: string) => token.replace(/^[^A-Za-z0-9#{]+|[^A-Za-z0-9}]+$/g, "");
const tokens = (k: string) => prose(EGY[k]).split(/\s+/).map(bare);
/**
 * 第十节:只许整体出现的专名词组。七个星期名按行星命名,Ra、Iah、Heru、Sebeg、Wepesh、Sebau、Ka
 * 只在这七个词组里放行;Maaty 只在两个厅名里。词组整体算一个词(「Hru Ra」),所以单出现的 Ra 仍是生词。
 */
const WHOLE_PHRASES = [
  "Hru Ra", "Hru Iah", "Hru Heru Desher", "Hru Sebeg", "Hru Heru Wepesh", "Hru Sebau", "Hru Heru Ka Pet",
  "Wesekhet Maaty",
];
const PHRASE_RE = new RegExp(
  `(?<![A-Za-z-])(${[...WHOLE_PHRASES].sort((a, b) => b.length - a.length).join("|")})(?![A-Za-z-])`,
  "g"
);
/**
 * 一条文案里的词:去占位符、去该键的技术词,取字母串;连字符复合词(Wa-Ek)算一个词。
 * 第十节:后置小词 -Ef(其 / 它的)接在任何词后都合规,所以 Iri-Ef 拆成 Iri 与 -Ef 两个词。
 * 第十一节:-I(我的)同理,Sedjem-I 拆成 Sedjem 与 -I。
 * 第十五节(Design E 组):-Ek(你的)必须接在词后 —— Hesb Maa-Ek、Ren Hesb Ba-Ek、Per-Ek —— 同样拆开。
 * 第十七节:独立的 Ek 废止(「你」写 Djes-Ek、「我」写 -I),Ek 从小词表删除;连字符形(Djes-Ek、Er-Ek)照拆。
 */
const words = (k: string) => {
  const text = prose(EGY[k]);
  const phrases = [...text.matchAll(PHRASE_RE)].map((m) => m[1]);
  const rest = text
    .replace(PHRASE_RE, " ")
    .split(/\s+/)
    .filter((t) => !(TECHNICAL[k] ?? []).includes(bare(t)))
    .flatMap((t) => t.match(/[A-Za-z]+(?:-[A-Za-z]+)*/g) ?? [])
    .flatMap((w) => {
      const m = /^(.+)(-Ef|-I|-Ek)$/.exec(w);
      return m ? [m[1], m[2]] : [w];
    })
    // 第三十三批:X-N 是已登记词 X 的完成式(Hab-N、Sesh-N-Ek、Hab-Ba-N),不是新词 —— 人称后缀在上一步已剥掉,
    // 所以 Sesh-N-Ek 此时是 Sesh-N。-N 只剥一次,Hab-Ba-N 剥成 Hab-Ba 与 -N。
    .flatMap((w) => {
      const m = /^(.+)(-N)$/.exec(w);
      return m ? [m[1], m[2]] : [w];
    });
  return [...phrases, ...rest];
};

/**
 * 定稿词表:词根 39 个、审核域词根 18 个、笔误修订词根 24 个、一词一义词根 14 个、收口词根 5 个、末轮收口词根 12 个、
 * 第七节词根 4 个、语法小词 18 个,逐字照抄。
 * 「Duat / Pet」「Er Hry」按空格拆成词;连字符写法(Djes-Ef、Neb-Medu、Hemet-Sesh……)照抄为一个词形。
 */
const ROOTS = [
  "Ba", "Ren", "Ankh", "Medjat", "Sesh", "Medu", "Sekhem", "Wedja", "Mesut",
  "Dbh", "Khesef", "Hesy", "Hemes", "Taui", "Wesekhet", "Sab", "Nefer", "Isfet",
  "Shut", "Ib", "Wat", "Kheperu", "Kheper", "Gem", "Mut", "Khetem", "Djeret",
  "Hab", "Aq", "Wenen", "Baku", "Was", "Renpi", "Qebeh", "Duat / Pet",
];
/** 审核域(social_moderation)。Imen 隐藏 / Fekh 删除·解除;Menkh 审核通过 / Hesy 批准转生;Djeseru 敏感词;禁言原写 Gerh,第三十三批换成 Ger。 */
const ROOTS_MOD = [
  "Sedjem", "Wesheb", "Djeseru", "Imen", "Fekh", "Per", "Aat", "Redi",
  "Mehy", "Kher", "Hemet", "Betau", "Shemsu", "Neb-Medu", "Khet", "Menkh", "Ankh Wehem",
];
/** 笔误 · 一词多写 · 英文残留。Wesir(神名)与 Wser(强)是两个词,不可互改;Maakheru 不是 Mekher 的异写(第三十三批已废止)。 */
const ROOTS_FIX = [
  "Hemsu", "Remetj", "Sep", "Dbh", "Mekher", "Aaru", "Wesir", "Wser", "Smen", "Wen", "Mut",
  "Ammit", "Weret", "Fai", "Sebkhet", "Hesmen", "Hep", "Djadjat", "Gesu", "Hemet-Sesh", "Medu-Sesu",
  "Wat-Ha", "Per-Hemsu", // Per-Hemsu 第十四节废止(租户写 Per),照抄定稿不删;已废止写法那条拦住它
];
/**
 * 一词一义收口(第四节,Sekhem 九义拆净)。Ini(加载)、Wen-Khetem(开关)、Arrwt(通路)、Wa-Ek(仅自己)为新词,
 * 其余是把已在用的词正式定为该义。「私密」第四节行里写作两词 Wa Ek,第五节确认为连字符合成词 Wa-Ek(同 Djes-Ef)。
 */
const ROOTS_SPLIT = [
  "Smen", "Was", "Aha", "Setep", "Ini", "Wen-Khetem", "Ta", "Wat", "Arrwt",
  "Netjer", "Wa-Ek", // Mesqet 第三十五批废止(权限矩阵写 Sesh Was)
];
/** 设置 / 加载 / Sethety 收口(第五节)。Pet-Sesh(模板,定式之书)为新词;其余四个是把已定的词派给 Sethety 的旧义项。 */
const ROOTS_CLOSE = [/* Pet-Sesh 第三十五批改 Senn */ "Setep", "Renu", "Nefer", "Isfet"];
/**
 * Sethet / Seshem / Pert 收口(第六节,末轮)。Khedu(活动)、Sepdet(时戳)、Djedu(条文)、Bek(导出,与 Ini 成对)、
 * Tut-Hesb(图表)为新词;其余是把已在用的词派给 Sethet / Seshem 散出去的义项。Seshem 收口后唯一义是推进。
 */
const ROOTS_FINAL = [
  "Iri", "Seshem", "Hetep", "Menkh", "Wen", "Tut-Hesb", // Khedu、Sepdet、Djedu、Bek 第三十五批废止
];
/**
 * 「失败」写法与零星收口(第七节)。Hab-Ba(调拨 / 遣魂)此前全库 17 次却失登,这里补登;Kheper 只表「成为、发生」;
 * Khetem 结案与失败无关;Menmen(连续)为新词,与 Wehem(再一次)分开。
 */
const ROOTS_LATE = ["Hab-Ba", "Kheper", "Khetem"]; // Menmen 第三十五批改 Hau
/**
 * 灵魂端 App 新增词根(一之八,24 个):书信 6、受刑 6、朋友圈 9,补登 3(Sau 保存、Nehem 移入、Khesbedj 墨蓝)。并表时与已定词根冲突的 8 处已按定稿改写
 * (关注 Mehy → Nehes、念 Ib-Aa → Sekha、表态 Ib-Djed → Sehed、互关复用 Senb、可见范围 Aat Maa 不新造……)。
 */
const ROOTS_APP = [
  "Hen", "Sedja", "Weshed", "Senb", // Shemes、Ates 第三十五批废止(Shat、Hru Neb)
  "Ahau", "Nedj", // 受刑 Shepet / Sekhet-Shepet 第三十三批改 Idryt / Sekhet-Idryt
  "Sehed", "Hai", "Sekha", "Dua", "Iakeb", "Nehes", "Nehesu", "Wen-Neb",
  "Sau", "Nehem", "Khesbedj",
];
/**
 * 第九节「384 条占位审定」新增词根 10 个,另加小词组合 Er Pehwy(至多;Er、Pehwy 已在小词表)。
 * Shesep 收(认领 / 采信 / 新收)、Sepy 余、Djed 引用(与 Djedu 条文分开)、Iru 类别、Khenn 冲突、Djai 越界、
 * Hesep 层(与 Ta 界域分开;第三十三批改 Redu)、Qab 中、Shem 行 / 动身、Tartaros 专名。
 */
const ROOTS_NINE = ["Shesep", "Sepy", "Djed", "Iru", "Khenn", "Djai", "Qab", "Shem", "Tartaros", "Er Pehwy"];
/**
 * 第十节「egy 旧词审定 · 277 个」的「进表」一节:给旧账里的词补上义项,新词根只有 Dens 与 Khebi 两个;
 * Nub(金 / 琥珀)与 Sab Sia、Sab Sen、Sedjem Sab、Em Sekhet、Sepu Wedja 是用已有词组合出的新写法
 * (Sepu 是 Sep 的复数「诸条」,第三节笔误一节已登;这里随 Sepu Wedja 一起入表)。
 */
const ROOTS_TEN = [
  "Maa", //         看 / 见 / 查核 —— 只读 Maa Wa、审计日志 Medew Maa
  "Maat", //        真 / 实 / 正 —— 证据 Medu Maat;兼作女神名。功德写 Nefer,不写 Maat
  "Sekhet", //      站 / 节点 / 步 —— 位置 Sekhet、在押 Em Sekhet;芦苇之野 Sekhet Aaru 整体是专名
  "Hru", //         日 / 天 —— 今日 Hru Pen,{{days}} 天 Hru {{days}}
  "Renpet", //      年
  "Abed", //        月
  "Sefekh", //      周
  "Unut", //        小时(计时单位),与 Tera(时间 / 调度)分开
  "At", //          分钟
  "Djet", //        永久 —— 长明灯 Khabes Djet;问候语里的 Djet 已换掉
  "Hery", //        上 / 高位 —— 只用于 Sab Hery(管理员)与 Seshem Er Hery(越级)
  "Heri-Tep", //    首领 / 主持 —— 殿主 Heri-Tep Per Ahet
  "Senn", //        复制
  "Netjeru", //     Netjer 的复数(第三十三批起只作「神」,角色写 Iaut)
  "Tepyu", //       Tepy 的复数 · 前者 —— 前世 Ankh Tepyu
  "Khery", //       下 / 下方 / 下一个
  "Rekh", //        知 —— 忘记密码 Nen Rekh Sekhem
  "Tut", //         像 / 图标 / 头像(Twt 换成 Tut)
  "Sen", //         同侪 / 二 —— 第二次死亡 Mut Sen
  "Iyi", //         来 / 回 / 到 —— 返回 Iyi Er
  "Hehy", //        检索 / 搜索
  "Qen", //         勇 —— 怯懦 Nen Qen
  "Nut", //         籍贯 / 起源地(「位置」不用它)
  "Sepat", //       地区 —— 只用于时区 Ahet Sepat
  "Hesb", //        计 / 数 —— 容量 Hesb Aq、排序 Hesb
  "Redu", //        份 / 占比 / 分布
  "Mer", //         期望 / 愿 —— 「可选」不写 Mer,写 Nen Sesen
  "Djes", //        自 / 本人 —— 个人中心 Djes
  "Shu", //         空(羽一律 Shut)
  "Bin", //         恶(形容) —— 三恶道 Wat Bin 3
  "It", //          父 / 上级 —— 父级 It,顶级 Tepy
  "Sa", //          安全 / 护 —— 只作「安全」
  "Sedjer", //      延后 / 暂缓 / 休眠 / 静音(第三十一批)
  "Menu", //        菜单(借词)
  "Kat", //         组件(技术)
  "Menf", //        令牌(技术)
  "Desher", //      红
  "Wadj", //        绿
  "Kem", //         黑 / 深色
  "Hedj", //        白 / 浅色
  "Nedjes", //      小
  "Nub", //         金 / 琥珀(新写法,替换 Sesheshet)
  "Gereg", //       欺 / 伪
  "Sma", //         杀(Sema 因此换成 Senb)
  "Sebi", //        叛 / 渎
  "Awn", //         贪
  "Awt", //         畜 —— 畜生道 Wat Awt
  "Heqer", //       饿 —— 饿鬼道 Wat Khaibit Heqer
  "Khaibit", //     影 / 鬼
  "Sia", //         智 —— 顾问 Sab Sia
  "Wah", //         等 / 久
  "Mu", //          水 / 汤 —— 孟婆汤 Mu Mengpo
  "Itru", //        河 —— 忘川 Itru Lethe
  "Iaut", //        职 / 役 —— 审批角色 Iaut Sab
  "Dens", //        重(新词根) —— 心重于羽 Ib Dens Er Shut;权重 Dens
  "Khebi", //       减 / 衰减(新词根) —— 衰减后 Khebi Seth
  "Sab Sia", //     顾问
  "Sab Sen", //     联合审判官
  "Sedjem Sab", //  官员端「通知」,与推送 Sedjem Ba 成对;单写 Sedjem 是「举报」
  "Em Sekhet", //   在押
  "Sepu Wedja", //  审判队列
];
/**
 * 第十一节「审定没覆盖的义项」:新词根只有 Neheh 一个;Ren-Sesen 是组合写法(Ren 名 + Sesen 许,和 Sab Sia 同类),
 * 其余是用已有词组合出的写法。
 */
const ROOTS_ELEVEN = [
  "Neheh", //       始终 / 恒常(权限锁定);与 Djet(永恒)分开,两者不互换
  "Sepu Hemsu", //  系统的队列(后台任务队列);Sepu Wedja 只给审判队列
  "Aat Pen", //     这一节(界面分区)
  "Per Hemsu", //   服务器(Per Aa 是「法老」,废止)
  "Demedj Mut", //  死亡同步(同步 Demedj;第三十三批,原 Senb Mut)
  "Tepy Iri", //    发起
  "Khet Demedj", // 关联项(第三十三批,原 Khet Senb)
  "Ta Ahau", //     中立界域类型(暂留之地)
];
/**
 * 第十二节「36 词逐键审定」的新登记:新词根 Hem、Imy-Ra;Sia 已在第十节表里,这里正式登记「解读 / 领会」义项;
 * 其余是组合写法。Iwen(颜色)没有登记:第十节已把它换成 Unemu(当时写在 accent_hex_too_dark 里;规范 v2 连键一起删了)。
 */
const ROOTS_TWELVE = [
  "Sia", //           解读 / 领会
  "Hem", //           仆 / 执行者(worker)
  "Imy-Ra", //        监理
  "Nen Shu", //       必填(不空)
  "Ren Hesb", //      ID(名 + 数),不再写 Ren Aa
  "Per Pen", //       本域;租户写 Per
  "Per Hena", //      参与方
  "Per Tepy Iri", //  发起方
  // 助手管理页那一批(2026-09-29):Sip 新造,评测 / 查验(Smen Seth 按「X Seth = 已 X」读作「已设置」);
  // Sia 同时作「模型」、Kat 同时作「工具」,Design 归为同一义项(领会的器、器)。
  "Sip", //           评测 / 查验
  // 警告推送那一批(2026-09-29,Design 语气审):Sebayt 新造,警告 / 训诫(本义「教诲」);不借 Sedjem(举报 / 通知)或 Khesef(驳回)。
  "Sebayt", //        警告 / 训诫
  // 关于页那一批(2026-10-01,Design 第十三节):Wedj 新造,版权许可(本义「令 / 所命」,作者对作品用法的规定);
  // 不借 Sesen(泛义「准许」),也不借 Was(系统权限 —— permissions.* 里的 Was 不动)。
  "Wedj", //          版权许可
  // 助手向量检索那一批(2026-09-30,画布 1l):三个新词根;重建不另立词根,写 Wehem Iri(再做)。
  "Khent", //         向量(本义「面向」)
  "Wekha", //         检索(本义「寻」;与 Gem 命中成对)
  "Shad", //          截断(本义「割」)
  "Aa", //            数量 / 维度 —— 早已在用而一直没登记,Design 在 1l 补登
  // 助手「供应商」区块那一批(2026-09-30,画布 provider-platforms 的 egy 表):Design 在表里直接写的两个 -Ek 复合词
  // (「你的」,同 Wa-Ek 的构词)。待 Design 在词表里正式确认。
  "Djes-Ek", //       你自己(手填模型名 / 手动填写)
  "Setep-Ek", //      你所选的(模型)
  // 流式输出与备用供应商那一批(2026-10-01):Heri-Tep 锁定为「殿主」,主 / 备供应商写 Per Sia Wa / Per Sia Sen
  // (Wa = 一,Design 在词表新登的义项;Sen = 二,第十节已登)。「两者」写 Wa Hena Sen(主与备)。
  // 起初登记过的 Idenu(备用)已整批换掉、不再使用,随之删除。
  "Wa", //            一(主供应商 Per Sia Wa)
];
/**
 * 第十节「专名照用」。只作专名,不是词根:四文明名每个只留一个写法(Sherer / Kemet / Haunebut / Europa),
 * 冥界统一「Duat + 国名」;欧洲地狱各圈改用与炼狱同一套拉丁罪名。技术词 IP / JPEG / MB / PNG / WebP / Webhook
 * 原样;MODERATOR 只作代码示例(见下面那条);A(快捷键)与 N 是键名 / 变量名。
 */
const PROPER_NAMES = [
  // 第七十一批:产品名与但丁的篇名,各语言都不译。
  "GitHub", "Django", "Chromium", "Firefox", "Mobile Chrome", "Inferno",
  "Qinguang", "Chujiang", "Songdi", "Wuguan", "Yanluo", "Biancheng", "Taishan", "Dushi", "Pingdeng", "Zhuanlun",
  "Daishensuo", "Tianjie", "Mengpo", "Sherer", "Yangliu",
  "Limbo", "Malebolge", "Acheron", "Lethe", "Dante", "Culpa", "Poena", "Superbia", "Invidia", "Ira", "Acedia",
  "Avaritia", "Gula", "Luxuria", "Haeresis", "Violentia", "Proditio", "Paradiso Terrestre", "Leimon", "Kristos",
  "Haunebut", "Gorgias", "Kemet", "Wepwawet", "Europa",
  // 第五十五批补充(55b,2026-10-28):受洗 Baptisma、伊壁鸠鲁派 Epicurei 照拉丁原样；出处编号「Inf. X」整体使用、不拆不译。
  "Baptisma", "Epicurei", "Inf", "X",
  // 第五十七 / 五十八批(Design,2026-10-28/29,用户同意):地府专名照地府界名的惯例写拼音 —— 城隍四级 Du / Fu / Zhou / Xian、
  // 封号、二十五司(Per + 司名)、七座大地狱、鬼差、十三站;四大部洲写梵名(不带长音);欧洲前庭 Antinferno、卡戎 Charon;
  // 土地司 Tudi(司名;土地公本身仍是 Netjer Ta)。出处「Inf. III」同「Inf. X」整体使用。
  "Du", "Fu", "Zhou", "Xian", "Chengtian", "Jianguo", "Simin", "Shengfu", "Mingling", "Wang", "Weiling", "Gong",
  "Lingyou", "Hou", "Xianyou", "Bo",
  "Yinyang", "Gongcao", "Dianji", "Jibu", "Duguan", "Caibo", "Tudi", "Liangmo", "Kaojie", "Jisi", "Yizhu", "Huofu",
  "Mingyi", "Bingzhang", "Xingxun", "Jubu", "Xuncha", "Xingfa", "Anbu", "Quandian", "Xuming", "Yingzao", "Qiaodao",
  "Ciji", "Shuyun",
  "Huo", "Heisheng", "Zhonghe", "Jiaohuan", "Renao", "Heibai", "Wuchang", "Niutou", "Mamian",
  "Huangquan", "Wangxiang", "Egou", "Jinji", "Yegui", "Mihun", "Gongyang", "Guijie", "Lianhua", "Huanhun",
  "Purvavideha", "Jambudvipa", "Aparagodaniya", "Uttarakuru", "Antinferno", "Charon", "III",
  // 第五十七批(Design,2026-10-28):忆善河 Eunoë 写拉丁字母原样 Eunoe,和 Lethe 一样当专名(地上乐园那一行)。
  "Eunoe",
  // 第四十七批(用户定):城隍 / 九华山照中国地名用拼音的先例;亚洲照 Europa 借词。
  "Chenghuang", "Jiuhua", "Asia",
  // 第十一节:梵语借词,和 Kristos 同类(阿修罗道 Wat Asura)。
  "Asura",
  // 第十二节:成都(如:成都)。
  "Chengdu",
  // 第十五节(egy 第四节审定,v3,2026-10-02):三个专名原样引用(魔鬼审判 Wedja Apep、米诺斯之庭 Wesekhet Minos、冥界哈迪斯 Hades),
  // 一个新词根 Meh(满;将满 Er Meh);Enter / Esc 是键名原样保留(同 IP、PNG)。
  "Apep", "Minos", "Hades", "Meh", "Enter", "Esc",
  // 第五十四批第二批(Design,2026-10-27):埃及申诉链里的荷鲁斯单独出现(此前只在星期名整词里)。
  "Heru",
  // 同批(用户定):托特 Djehuty 是专名;Browser 照 Webhook / JSON 原样写拉丁字母。
  "Djehuty", "Browser",
  "IP", "JPEG", "MB", "PNG", "PDF", "CSV", "WebP", "Webhook", "MODERATOR", "A", "N",
  // 词表第十三节:厂商名原样引用(兼容写 Mi OpenAI),不再用 Iru Wa / Iru Sen(要看下拉顺序才读得懂)。
  "Anthropic", "OpenAI",
  // 第十九批(Design):Authenticator 是去应用商店搜索的关键词 —— 译成 egy 就搜不到了,所以按专名原样登记。
  // 规则:凡是「要用户照抄去别处输入的词」才算专名;不是随手把英文词放进来的口子。
  "Authenticator",
  // 第三十三批(Design):HEIC / GBK / UTF 是格式与编码名;Excel 的「CSV UTF-8」是要用户在 Excel 里找的菜单,Ctrl 是键名(同 Esc)。
  "HEIC", "GBK", "UTF", "Excel", "Ctrl", "UTC",
  // 同一条规则用于「供应商」区块的平台下拉(画布 provider-platforms,2026-09-30):厂商 / 产品名原样。
  "DeepSeek", "Qwen", "Kimi", "Doubao", "Gemini", "SiliconFlow", "OpenRouter", "Ollama",
  // v4(Design 第七批,2026-11-06,用户同意):地府十二时辰照地府拼音的惯例(Hai 已是词根,同形,不另登);
  // 鬼门关 Guimen、奈河 / 奈何桥 Naihe 同(第一、二批的地图键带进来的,第七批专名表漏列)。
  "Zi", "Chou", "Yin", "Mao", "Chen", "Si", "Wu", "Wei", "Shen", "You", "Xu", "Guimen", "Naihe",
  // 欧洲祈祷时辰写拉丁原名,和 Superbia 等罪名同一个做法。
  "Matutinum", "Laudes", "Prima", "Tertia", "Sexta", "Nona", "Vesperae", "Completorium",
  // Tab 是键名(同 Enter / Esc / Ctrl);阿努比斯 Anpu(判决文书「Anpu Em Fai」);欧洲文书的装饰标题 SENTENTIA。
  // 希腊文书的 ΚΡΙΣΙΣ 不用登记:分词只取拉丁字母。
  "Tab", "Anpu", "SENTENTIA",
  // v4 第十八批(2026-11-09):但丁三部曲第二部 Purgatorio(与 Inferno、Paradiso 成组);奈河 Itru Nai 的 Nai。
  "Purgatorio", "Nai",
  // v4 第八批(Design,2026-11-06):hooks 是技术名词,同 Django、packages/core 照原文写;Francesca 是人名(欧洲导览第五步);
  // Wangsi 是枉死城的拼音(Nut Wangsi),照地府专名写拼音的惯例 —— 不写 Nut Mut Nen Maat,那会让含「功」的键里出现 Maat。
  "hooks", "Francesca", "Wangsi",
  // v4 第十一批(Design,2026-11-06):《理想国》照希腊原名 Politeia(与 Gorgias 同,判官落印时选的两篇文书之一)。
  "Politeia",
  // v4 第十二批(Design,2026-11-07):阿墨勒斯河(《理想国》621a 勒忒平原上的河),照希腊原名(GR 6,导览第 6 站)。
  "Ameles",
];
const PARTICLES = [
  "Em", "Nen", "Tepy", "Pehwy", "Wehem", "Pen", "Ky", "Neb", "Wa",
  "Er", "Hena", "Djer", "Dy", "Djes-Ef", "Er Hry",
  // 第十节:如 / 同(例如 Mi)、是(与 Nen 相对)、后置的「其 / 它的」(Iri-Ef;-Es 换成 -Ef,界面不分性别)。
  "Mi", "Iu", "-Ef",
  // 第十一节:属格 En(只用在两个名词之间,Sesh En Ba;形容词尾的「的」不写);后置 -I(我的,Sedjem-I)。
  "En", "-I",
  // 第十四节:In 表「由 / 被」(触发人 Iri In);En 从此只作属格。
  "In",
  // 第十五节(Design E 组):后置 -Ek(你的),接在词后(Hesb Maa-Ek)。
  "-Ek",
  // 第三十三批:后置 -N(完成式 sḏm.n=f 的 n)。取代已废止的后置标记 Seth;见 words() 的拆分。
  "-N",
];
/** 第十五批(Design,2026-10-10):Hat 新词根,前面 / 在前;只用在 sentence_plan.errors.not_next。 */
const ROOTS_BATCH15 = [
  "Hat", //           前面 / 在前
];
/** 第十六批(Design,2026-10-10):新词根;只登记已有键用到的(Mawy / Sni 等随待审键一起等)。 */
const ROOTS_BATCH16 = [
  "Djama", //         文件
  "Nemet", //         步
  "Pesh", //          页
  "Smi", //           报告
];
/** 第十七批(Design,2026-10-10):Mawy 更新、Sni 跳过;其余词根此前已登记。 */
const ROOTS_BATCH17 = [
  "Mawy", //          更新
  "Sni", //           跳过
];
/** 第二十批(Design,2026-10-11):Ra 光 —— 只用在扫码页的手电筒上(scan.torch / scan.torch_on)。 */
const ROOTS_BATCH20 = [
  "Ra", //            光
];
/** 第二十三批(Design,2026-10-11,密码要求清单):Rekh-Tw「人尽皆知的」(常见密码)、Pw「它是」。 */
const ROOTS_BATCH23 = [
  "Rekh-Tw", //       常见的、人尽皆知的
  "Pw", //            (系词)它是
];
/** 第二十八批(Design,2026-10-13,列菜单):Iwn「柱」,这里指表格的「列」。 */
/** 第二十九批(2026-10-15):Redi(放下)多一个义项「粘贴」,只用在 soul_app.mfa.copied_clears。不是新词根。 */
const ROOTS_BATCH28 = ["Iwn"];
// 第二十八批第二批稿(W3 通知):Sedjer = 安睡,只用在 `Nen Sedjer`(必收);Shat = 书写的信件,指「邮件」。
const ROOTS_BATCH28B = ["Sedjer", "Shat"];
// 第二十八批 W2 登录设备:Ikhet = 设备。
const ROOTS_BATCH28C = ["Ikhet"];
// 第五十四批(用户定,2026-10-27):Design 建议的新词根 Swri = 饮(孟婆汤)、Nis = 召唤(邀请官员)、Shewet = 应用商店。
// Wer = 大 / 大写(Medu Wer),从第十二节废止名单里拿出来复用。
const ROOTS_BATCH54 = ["Swri", "Nis", "Shewet", "Wer"];
// 同日第四批(用户定):Wet = 裹缠 / 木乃伊(Em Wet)、Qeres = 安葬 / 葬仪、Khat = 身体、Heka = 咒语。
// Wet 与 Wat(路)只差一个字母;Design 的备选 Sah 在第十二节废止名单里，没用。
const ROOTS_BATCH54B = ["Wet", "Qeres", "Khat", "Heka"];
/**
 * 第五十八批(Design,2026-10-29):新词根 药 Pekhret、战争 Mesha(用户同意采用)。Design 同批建议的 火 Sedjet、
 * 毒 Metu 撞了已废止写法(Sedjet 在 ABOLISHED_TEN_WORDS,Metu 已改用 Ahet),第五十九批另定(见下)。
 */
const ROOTS_BATCH58 = ["Pekhret", "Mesha"];
/** 第五十九批(Design,2026-10-29):火焰 Nesret(放火 Redi Nesret Er Per);制毒定为 Iri Mu Mut(不另立词根)。 */
const ROOTS_BATCH59 = ["Nesret"];
/**
 * 第六十三批(Design,2026-10-29,用户同意采用):数据范围 Tash(tꜣš,边界)、机构 Hut(ḥwt,署 / 府)。
 * 替代写法 Taui Maa(Taui 本义是文明)与 Kher Sab(Sab 是官员)整体换掉;organization.title 从 Per 改成 Hut。
 */
const ROOTS_BATCH63 = ["Tash", "Hut"];
// 第六十七批(用户 2026-11-01 定):Shena 拉黑(šnꜥ,本义「挡在门外」);不借 Khesef,那是「驳回」,灵魂端「转生申请被驳回」就写 Khesef Seth。
// 解除拉黑写 Sehen Shena。
const ROOTS_BATCH67 = ["Shena"];
/**
 * v4 第六、七批(Design,2026-11-06,用户同意采用):右 Wenmy、左 Semehy(滑卡方向与厄尔神话的左右)、
 * 口 / 洞口 Tephet(四口之间)、坐 Hems、夜 Gereh(时辰)、季 Tera(概览趋势)。
 * 第三批收的 Nedjnedj 不登:它原来的两个键改用了 officer_assist.*,包里没有地方用它。
 */
// 第二十九批:Asphodelos = 阿斯福得(专名,同 Tartaros / Lethe 的写法)。
const ROOTS_BATCH29 = ["Asphodelos"];
/**
 * 第三十三批(Design,2026-11-13,egy 词根修正 · 第 1–8 条与第 11 条;依据 docs/lore-verification/egy-lexicon-roots.md):
 * 废止 Seth(后置「已」,和塞特神同形)、Unemu(wnmw 是「食物」)、Ahet(ꜣḫt 是地平线)、Khemen、Wetep、Sehen(sḥn 是「命令」)、
 * Sesen(ssn 是「呼吸」)、Gerh(grḥ 是「夜」)、Senb(snb 是「健康」)、Weret Maaty。完成义改写「动词 + -N」(sḏm.n=f)。
 * 替换:Iwen 颜色(jwn)、Semawy 更新 / 修改(smꜣwj)、Sekher 处置 / 安排(sḫr)、Henen 应允 / 批准(hnn)、Ger 禁言(gr)、
 * Demedj 同步 / 连接(dmḏ)、Wesekhet Maaty 两真之殿;取消并入已登记的 Fekh,时间用已登记的 Tera。
 * Senb 只留三个「健康」义的键(THREE_HEALTH_KEYS)。
 * 另有 Medu Ib(供词)、Khet(东西)、Baku Tera(按时的活儿)是已登记词的组合,记在这里备查。
 */
// Ren-Henen(权限名,原 Ren-Sesen)、Sekher-Neb(原 Wetep-Neb)是旧复合词随词根一起换的新形;Semawy-Shepet(原 Khemen-Shepet)第二次交付再换成 Semawy-Idryt。
const ROOTS_BATCH33 = [
  "Iwen", "Semawy", "Sekher", "Henen", "Ger", "Demedj", "Medu Ib", "Baku Tera", "Ren-Henen", "Sekher-Neb",
];
// Hems 第三十三批并入 Hemes(同一个 ḥmsj)。
const ROOTS_V4 = ["Wenmy", "Semehy", "Tephet", "Gereh", "Tera"];
/**
 * 第三十三批第二次交付(Design,2026-11-14,第 9、10、12 条):Idryt 受刑(jdryt「惩罚」;不写 Khesfet,和 Khesef 退回撞形)、
 * Sepret 申诉(sprt「请愿」;不写 Seper,和 Sep 撞形)、Pesesh 份额 / 分布(psšt)。Sekhet-Idryt、Semawy-Idryt 是旧复合词随词根换的新形。
 * 举报改已登记的 Smi、角色改已登记的 Iaut、社交里的「人」改 Remetj、层改 Redu(本义台阶)。
 */
const ROOTS_BATCH33B = ["Idryt", "Sekhet-Idryt", "Semawy-Idryt", "Sepret", "Pesesh"];
/**
 * 第三十四批(Design,2026-11-14):Shenu 王名圈(šnw);希腊借词 Psephos(ψῆφος,陪审铜票;白票 Psephos Hedj、黑票 Psephos Kem)、
 * Ostrakon(ὄστρακον,陶片),与 Asphodelos、Tartaros 同一路转写。风险写已登记的 Bin,不写 Sethet。
 */
const ROOTS_BATCH34 = ["Shenu", "Psephos", "Ostrakon"];
/**
 * 第三十五批(Design,2026-11-14):Tehi 错误(thj「走偏、违犯」)、Shat 书信(šꜥt,第二十八批已登作「邮件」)、Hau 过度(ḥꜣw)、
 * Min 现在(mjn「今天、此刻」)、Teka 灯(tkꜣ)、Qed 主题(qd「形貌」)、Shaa 开始(šꜣꜥ)。其余是已登记的词派给废止词的义项:
 * 支出 Redi、活动 Baku、条文 Hep、时戳 Tera、模板 Senn、类别 Iru、紧急 Wer、权限矩阵 Sesh Was、柱 Iwn、每天 Hru Neb;
 * 第三十四批积压的组合:Sesh Wer 太史令、Shena 行锁、Iri Wa 事务、Neb Er Nen 整笔回滚。造词 Hemsu / Menf / Sherer 保留(Design 词根表标「造词」)。
 */
const ROOTS_BATCH35 = ["Tehi", "Hau", "Min", "Teka", "Qed", "Shaa"];
/**
 * 第二十七批(Design,2026-10-12):没有新词根。两个由已登记词组成的新组合,记在这里备查 ——
 * Iri Ky「替换」(敏感词被打码;不用 Imen,那是「隐藏」)、Per Ky「对方」(移交里的另一个殿)。
 */
const LEXICON = new Set([
  ...[...ROOTS,...ROOTS_MOD, ...ROOTS_FIX, ...ROOTS_SPLIT, ...ROOTS_CLOSE, ...ROOTS_FINAL, ...ROOTS_LATE, ...ROOTS_APP, ...ROOTS_NINE, ...ROOTS_TEN, ...ROOTS_ELEVEN, ...ROOTS_TWELVE, ...ROOTS_BATCH15, ...ROOTS_BATCH16, ...ROOTS_BATCH17, ...ROOTS_BATCH20, ...ROOTS_BATCH23, ...ROOTS_BATCH28, ...ROOTS_BATCH28B, ...ROOTS_BATCH28C, ...ROOTS_BATCH54, ...ROOTS_BATCH54B, ...ROOTS_BATCH58, ...ROOTS_BATCH59, ...ROOTS_BATCH63, ...ROOTS_BATCH67, ...ROOTS_V4, ...ROOTS_BATCH33, ...ROOTS_BATCH33B, ...ROOTS_BATCH34, ...ROOTS_BATCH35, ...ROOTS_BATCH29, ...PROPER_NAMES, ...PARTICLES].flatMap((e) => e.split(/ \/ | /)),
  ...WHOLE_PHRASES,
]);

/**
 * 封闭词汇登记表(support/egyVocabulary.json):egy 文案用到的
 * 每个词形 → 出现次数、是否在定稿词根 / 小词表内。**由本文件生成,不手抄**:
 *
 *     EGY_VOCAB_WRITE=1 npx jest egyLexiconRules    # 在 frontend/ 下;写完再跑一次看绿
 *
 * 写的那一次仍按旧表断言(import 在写之前),所以会红;第二次才是结论。
 */
type VocabEntry = { count: number; lexicon: boolean };
const usage: Record<string, VocabEntry> = {};
for (const k of KEYS) {
  for (const w of words(k)) usage[w] = { count: (usage[w]?.count ?? 0) + 1, lexicon: LEXICON.has(w) };
}
const USAGE = Object.fromEntries(Object.entries(usage).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
if (process.env.EGY_VOCAB_WRITE === "1") {
  const lines = Object.entries(USAGE).map(([w, e]) => `  ${JSON.stringify(w)}: ${JSON.stringify(e)}`);
  writeFileSync(path.join(__dirname, "support/egyVocabulary.json"), `{\n${lines.join(",\n")}\n}\n`);
}
const REGISTERED = VOCABULARY as Record<string, VocabEntry>;
/** 定稿词表之外、尚待 Design 审定的旧词。只许删,不许加。 */
const OFF_LEXICON = new Set(OFF_LEXICON_DEBT as string[]);

describe("egy 词表规则", () => {
  it("摊平后拿到了整份包(扫不到东西的扫描器会让下面全部通过)", () => {
    expect(KEYS.length).toBeGreaterThan(1800);
  });

  it("修订表 731 个键与包里逐字一致", () => {
    const table = REVISIONS as Record<string, string>;
    // 778 → 774:规范 v2 撤掉强调色,settings 里四个键连同修订一起删除。
    // 771 → 752:2026-10-23 删除 19 个无代码读的键(见文件头)。
    // 752 → 751:2026-11-02 删除无代码读的 soul_accounts.account.provisioned。
    // 751 → 745:2026-11-06(用户决定)删掉灵魂端「终局，没有转生」页,soul_app.lexicon.{default,eg,eu}.no_rebirth_{title,body} 一起删。
    // 745 → 742:2026-11-07 措辞审查(EG-9、EG-23)改了 zh / en 的意思,egy 三个键删掉等 Design
    // (actors.assessors.toggle、soul_app.lexicon.eg.no_past_lives / past_read_only,见 egyPendingKeys.json)。
    // 同轮五条随包回填:EG-10 湮灭写 Mut Sen(两条)、EG-17 杜阿特入口写 Duat Aq、EG-25 称心写 Fai Ib(两条)。
    // 742 → 731:2026-11-08 删除无人引用的 48 个键(messageKeysAreReferenced.test.ts),其中 11 个在修订表里。
    // 731 → 703:同日复查其余无人引用的键，删 93 个，其中 28 个在修订表里。
    // 703 → 698:2026-12-28 分诊并进案卷台、审计无权限页改用 403,五个键没有代码读了,删掉;同日「一页一个名字」,
    // 标题跟菜单走,realms.title 随包回填为菜单的 Iri Ta。
    // 698 → 697:同日定时任务页改用共用的殿名写法,scheduler.groups.tenant 没有代码读了,删掉。
    // 697 → 683:2027-01-01 规则变了,仍写旧规则的 egy 句子删掉,读作英文(不再造新词,见 egyPendingKeys.json)。
    // 683 → 682:2027-01-02 重发初始密码改说「已排队」,「已重新发送」(retry_sent)没有代码读了,删掉。
    expect(Object.keys(table)).toHaveLength(682);
    const drift = Object.entries(table)
      .filter(([k, v]) => EGY[k] !== v)
      .map(([k, v]) => `${k}: 表=${v} 包=${EGY[k]}`);
    expect(drift).toEqual([]);
  });

  it("每条的占位符集合与 zh-Hans 同键一致", () => {
    const mismatch = KEYS.filter((k) => placeholders(EGY[k]).join() !== placeholders(ZH[k] ?? "").join()).map(
      (k) => `${k}: egy=${placeholders(EGY[k])} zh=${placeholders(ZH[k] ?? "")}`
    );
    expect(mismatch).toEqual([]);
  });

  it("无撇号", () => {
    expect(offenders(KEYS, (v) => /['’]/.test(prose(v)))).toEqual([]);
  });

  it("无全大写词(技术词白名单除外)", () => {
    expect(
      offenders(KEYS, (v) => (prose(v).match(/\b[A-Z]{2,}\b/g) ?? []).some((w) => !CAPS_ALLOWED.has(w)))
    ).toEqual([]);
  });

  it("无已知英文残留", () => {
    const re = new RegExp(`\\b(${ENGLISH_RESIDUE.join("|")})\\b`);
    expect(offenders(KEYS, (v) => re.test(prose(v)))).toEqual([]);
  });

  it("已废止写法不再出现", () => {
    // Sekhem 只表密码:删除一律 Fekh(审核域定稿)。
    // 笔误一节:标「废止」的异写(Remetch、Sepr、Sep-U、词中大写的 AmMit)、词根表点名的笔误
    // (Djesef、Hemst、Maakher、Mekheru、Iaru、Semen、Wenu)、改用 Ahet 的 Metu、转生统一
    // Wehem Mesut 之后的旧写法 Wehem Ankh。
    // 第五节:Sethety(早期万能填充,不是词根;按义项分给 Pet-Sesh / Was / Setep / Smen / Nefer / Isfet / Renu)、
    // 保存 Pedet(→ Sau)、新 Werpet(→ Renpi)、加载 Khemut(→ Ini)。定稿表外的同形也按同键中文判义改掉了。
    // 第六节:Pert Abuf(密码旧写法,调度统一 Hab-Ba;定稿表外的 16 处调度键一并改了)。
    const abolished = [
      /Ma'a/, /Medu Sekhem/, /Em Sheemtet/, /Em Maa Seth/, /\bSend\b/, /\bSekhem Ma\b/,
      /\bRemetch\b/, /\bSepr\b/, /\bSep-U\b/, /\bAmMit\b/, /\bDjesef\b/, /\bHemst\b/, /\bMaakher\b/,
      /\bMekheru\b/, /\bIaru\b/, /\bSemen\b/, /\bWenu\b/, /\bMetu\b/, /\bWehem Ankh\b/,
      /\bSethety\b/, /\bPedet\b/, /\bWerpet\b/, /\bKhemut\b/, /\bPert Abuf\b/,
      // 一之八:恢复写作两词 Ankh Wehem,连字符形废止。
      /\bAnkh-Wehem\b/,
      // 第十节「换掉」:已从包里换净的旧词。数词一律阿拉伯数字(Diu / Khemet / Khemt / Fedu 废止);
      // 后置小词 -Es 换成 -Ef。仍在旧账清单里的(Aa、Aba、Kheme……)还有键没换,换净之后移进来。
      ABOLISHED_TEN,
      /[A-Za-z]-Es\b/,
      // 第十一、十二节:服务器 Per Aa(法老)→ Per Hemsu,宫殿 → Wesekhet。
      PER_AA,
      // 第十四节:租户一律 Per(连字符的 Per-Hemsu 废止;服务器 Per Hemsu 是两词,不受影响)。
      /\bPer-Hemsu\b/,
      // 第三十三批:词组 Weret Maaty(两真之殿)→ Wesekhet Maaty。
      /\bWeret Maaty\b/,
    ];
    expect(offenders(KEYS, (v) => abolished.some((re) => re.test(v)))).toEqual([]);
  });

  it("功德 / 功过写 Nefer (Isfet):中文含「功」的键里 Maat 只作 Medu Maat(证据)", () => {
    // 空扫保护:判据至少命中第十一节点名的四个键、第十四节改写的三个功过格键、与证据同句的推送键。
    const merit = KEYS.filter((k) => (ZH[k] ?? "").includes("功"));
    expect(merit).toEqual(
      expect.arrayContaining([
        "ledger.raw_merit", "ledger.book.col_merit", "judgment.queue.merit", "judgment.statute_polarity.MERIT",
        "ledger.book.title", "breadcrumb.menu.ledger", "scheduler.jobs.ledger_recalculate_tenant", "soul_app.push.never",
      ])
    );
    expect(offenders(merit, maatOutsideEvidence)).toEqual([]);
    // 放行的 Medu Maat 仍在「功」键里(否则上面那条只是没东西可放)。
    expect(merit.filter((k) => /\bMedu Maat\b/.test(EGY[k])).length).toBeGreaterThan(0);
  });

  it("Iwen 只表「色」、Unemu 已废止、Senb 只留三个「健康」键(第三十三批)", () => {
    expect(offenders(KEYS, hasUnemu)).toEqual([]);
    expect(offenders(KEYS, (v, k) => hasIwen(v) && !isColourZh(ZH[k] ?? ""))).toEqual([]);
    expect(KEYS.filter((k) => hasSenb(EGY[k])).sort()).toEqual([...THREE_HEALTH_KEYS].sort());
    // 「列」义的键(Iwn)里不出现 Iwen。
    expect(offenders(KEYS.filter((k) => /列/.test(ZH[k] ?? "")), hasIwen)).toEqual([]);
    // 空扫保护:「色」义的 Unemu 仍在。规范 v2 撤掉了强调色(settings.accent_color 连同键一起删了),
    // 剩下的那一处是 App 暂居结束时的「配色」。
    expect(hasIwen(EGY["soul_app.homecoming.body"] ?? "")).toBe(true);
  });

  it("Netjer 只表「神」:英文是 role 的键写 Iaut(第三十三批第二次交付)", () => {
    const roleKeys = KEYS.filter((k) => /\brole/i.test(EN[k] ?? ""));
    // 空扫保护:角色类键确实扫到了,而且其中确有 Iaut。
    expect(roleKeys.length).toBeGreaterThan(20);
    expect(roleKeys.some((k) => /\bIaut\b/.test(EGY[k]))).toBe(true);
    expect(offenders(roleKeys, (v) => /\bNetjeru?\b/.test(prose(v)))).toEqual([]);
    // 神祇义仍在。
    expect(/\bNetjer\b/.test(EGY["earthGods.title"] ?? "")).toBe(true);
  });

  it("Sedjem 不作「举报」:中文含「举报」的键写 Smi(第三十三批第二次交付;通知义的 Sedjem 照旧)", () => {
    const reportKeys = KEYS.filter((k) => (ZH[k] ?? "").includes("举报"));
    expect(reportKeys.length).toBeGreaterThan(10);
    expect(offenders(reportKeys, (v, k) => /\bSedjem\b/.test(prose(v)) && !SEDJEM_NOTIFY_IN_A_REPORT_KEY.has(k))).toEqual([]);
    // 豁免清单陈旧:键不再含 Sedjem 或中文不再写举报。
    expect([...SEDJEM_NOTIFY_IN_A_REPORT_KEY].filter((k) => !/\bSedjem\b/.test(EGY[k] ?? "") || !(ZH[k] ?? "").includes("举报"))).toEqual([]);
    expect(reportKeys.some((k) => /\bSmi\b/.test(EGY[k]))).toBe(true);
  });

  it("Hemsu 只表系统:中文含「判官」的键不出现 Hemsu(判官 Sab Wedja)", () => {
    // 同一句里也说了后端 / 服务端 / 接口的键(演示导览:「判官请求接口时服务端怎么回答」),Hemsu 是那个服务器,不是判官。
    const judgeKeys = KEYS.filter((k) => (ZH[k] ?? "").includes("判官") && !isSystemZh(ZH[k] ?? ""));
    expect(judgeKeys.length).toBeGreaterThan(5);
    expect(offenders(judgeKeys, hasHemsu)).toEqual([]);
  });

  it("Hemsu 只在系统 / 服务器 / 队列 / 连接义的键里(第十四节)", () => {
    expect(offenders(KEYS, (v, k) => hasHemsu(v) && !isSystemZh(ZH[k] ?? ""))).toEqual([]);
    // 空扫保护:三个义项各至少一处仍在。
    expect(hasHemsu(EGY["welcome.system_version"] ?? "")).toBe(true);
    expect(hasHemsu(EGY["error.description"] ?? "")).toBe(true);
    expect(hasHemsu(EGY["scheduler.run.enqueue_failed"] ?? "")).toBe(true);
  });

  it("废止名单按整词匹配:废止的 Shems 不误拦 Shat(书信)、Shemsu(随从)(第十五节门禁提醒)", () => {
    // 两个合规词与废止词只差一个字母 / 一个后缀;子串匹配会把它们一起拦下。
    expect(ABOLISHED_TEN.test("Shems")).toBe(true);
    expect(ABOLISHED_TEN.test("Shems Pen")).toBe(true);
    expect(ABOLISHED_TEN.test("Shat Pen Hab In Hemsu.")).toBe(false); // 书信第三十五批由 Shemes 改 Shat
    expect(ABOLISHED_TEN.test("Nen Ini Shemsu.")).toBe(false);
    // 空扫保护:两个合规词确实在包里,名单里也确实还有 Shems。
    expect(ABOLISHED_TEN_WORDS).toContain("Shems");
    expect(KEYS.some((k) => /\bShat\b/.test(EGY[k]))).toBe(true);
    expect(KEYS.some((k) => /\bShemsu\b/.test(EGY[k]))).toBe(true);
  });

  it("第十节「换掉」清单与旧账清单不重叠:换净了才能进废止名单", () => {
    expect(ABOLISHED_TEN_WORDS.filter((w) => OFF_LEXICON.has(w))).toEqual([]);
  });

  it("MODERATOR 只作代码示例:给人看的句子写 Heri-Tep Per Ahet", () => {
    expect(offenders(KEYS, (v, k) => /\bMODERATOR\b/.test(prose(v)) && k !== "permissions.role_name_placeholder")).toEqual([]);
  });

  it("失败一律 Nen + 动词:Nen Kheper 只在白名单里出现", () => {
    expect(offenders(KEYS, (v, k) => hasNenKheper(v) && !NEN_KHEPER_ALLOWED.has(k))).toEqual([]);
    // 白名单里的键若已不存在或不再含 Nen Kheper,就该删掉 —— 留着会替将来的「未成」背书。
    const stale = [...NEN_KHEPER_ALLOWED].filter((k) => !hasNenKheper(EGY[k] ?? ""));
    expect(stale).toEqual([]);
  });

  it("Dbh 政策:脱离上下文的键每个 Dbh 都写全 Dbh Wehem Mesut", () => {
    expect(offenders(KEYS, (v, k) => isDbhOutOfContext(k) && hasBareDbh(v))).toEqual([]);
    // 推送里至少还有 Dbh(否则这条对 soul_push 什么都没守),点名的键必须存在且含 Dbh。
    expect(KEYS.filter((k) => k.startsWith("soul_push.") && hasDbh(EGY[k])).length).toBeGreaterThan(0);
    expect([...DBH_OUT_OF_CONTEXT].filter((k) => !hasDbh(EGY[k] ?? ""))).toEqual([]);
  });

  it("Dbh 政策:页内键只写 Dbh,不补全 Wehem Mesut", () => {
    expect(
      [...DBH_IN_CONTEXT].filter((k) => /\bDbh Wehem Mesut\b/.test(prose(EGY[k] ?? ""))).map((k) => `${k}: ${EGY[k]}`)
    ).toEqual([]);
    // 清单陈旧:键不存在或已不含 Dbh。
    expect([...DBH_IN_CONTEXT].filter((k) => !hasDbh(EGY[k] ?? ""))).toEqual([]);
    // 两份清单不许重叠。
    expect([...DBH_IN_CONTEXT].filter((k) => isDbhOutOfContext(k))).toEqual([]);
  });

  it("Pert 只在调度键里出现(入口是 Aq,不是 Pert)", () => {
    expect(offenders(KEYS, (v, k) => !isDispatchKey(k) && /\bPert\b/.test(prose(v)))).toEqual([]);
  });

  it("Tehi 只表技术错误:中文不含「错误 / 出错 / 故障 / 异常」的键不出现 Tehi(第三十五批 Sethet → Tehi)", () => {
    // 第六节把它曾担的通过 / 活动 / 审计 / 证据 / 条文 / 时戳 / 顺序 / 资源……五十处散回各自的词,
    // settings 的冗余 Sethet 直接删。第六十一批起有两条例外(TEHI_ALLOWED),照 Sekhem 那条带陈旧检查。
    expect(offenders(KEYS, (v, k) => /\bTehi\b/.test(prose(v)) && !/错误|出错|故障|异常/.test(ZH[k] ?? "") && !TEHI_ALLOWED.has(k))).toEqual([]);
    expect(KEYS.some((k) => /\bTehi\b/.test(EGY[k]))).toBe(true);
    expect([...TEHI_ALLOWED].filter((k) => !/\bTehi\b/.test(EGY[k] ?? ""))).toEqual([]);
  });

  it("Hetep 只在 Em Hetep(再会)与 Ta Hetep(福地);Pet 不作「类别」(Pet Sep → Iru Sep)(第三十五批)", () => {
    expect(offenders(KEYS, (v) => /(?<![A-Za-z-])Hetep(?![A-Za-z-])/.test(prose(v).replace(/\b(Em|Ta) Hetep\b/g, "")))).toEqual([]);
    expect(offenders(KEYS, (v) => /\bPet Sep\b/.test(prose(v)))).toEqual([]);
    // 空扫保护:两个本义各至少一处仍在,Iru Sep 确实在。
    expect(EGY["auth.goodbye.title"]).toBe("Em Hetep");
    expect(EGY["realms.types.BLISS"]).toBe("Ta Hetep");
    expect(KEYS.some((k) => /\bIru Sep\b/.test(EGY[k]))).toBe(true);
  });

  it("Seshem 只表推进:中文不含「推进 / 越级 / 升级 / 上诉」的键不出现 Seshem", () => {
    // 第六节:创建 Iri、展开 Wen、开始 Tepy、图表 Tut-Hesb、系统层 Ta、开关 Wen-Khetem 都分出去了。
    // 「升级」是 workflow.status.ESCALATED 的中文(越级推进后的状态)。不设白名单,理由同上。
    // 「上诉」(第五十四批第二批,Design):灵魂把复核送进上级的申诉流程,与工作流的「上报」同一个 Seshem Er Hery。
    // 「超度」(第五十八批,Design):城隍把亡魂送上莲花台,「引领、送上去」,与「上诉」同一个 Seshem;
    //  第五十一批「超度回向」(阳间回向功德)用的是 Redi Nefer,两件事不混。
    // 「转交上级」不在这里(第六十批 P7,Design 更正第五十九批 N11):审批页截止那行与编辑器里的超时动作
    //  `workflow.editor.timeout.action.ESCALATE` 同写 Hab Er It;Seshem Er Hery 是申诉的「上报」,另一件事。
    expect(offenders(KEYS, (v, k) => /\bSeshem\b/.test(prose(v)) && !/推进|越级|升级|上诉|超度/.test(ZH[k] ?? ""))).toEqual([]);
  });

  it("第六十批 P7 / P8:截止那行的动作与编辑器里的超时动作同名", () => {
    const action = (a: string) => EGY[`workflow.editor.timeout.action.${a}`];
    expect(action("ESCALATE")).toBe("Hab Er It");
    expect(EGY["workflow.detail.deadline_line"]).toContain(`Er Khet: ${action("ESCALATE")}`);
    expect(EGY["workflow.detail.deadline_line_auto_reject"]).toContain(`Er Khet: ${action("AUTO_REJECT")}`);
    expect(EGY["workflow.detail.deadline_line_notify"]).toContain(`Er Khet: ${action("NOTIFY")}`);
    // Absence: 第五十九批的 Seshem Er Hery 不再出现在截止那几行里。
    expect(Object.keys(EGY).filter((k) => k.startsWith("workflow.detail.deadline") && /Seshem/.test(EGY[k]))).toEqual([]);
  });

  it("Sekhem 只表密码:中文不含「密码」的键不出现 Sekhem(白名单除外)", () => {
    expect(
      offenders(KEYS, (v, k) => hasSekhem(v) && !(ZH[k] ?? "").includes("密码") && !SEKHEM_PASSWORD_WITHOUT_THE_WORD.has(k))
    ).toEqual([]);
    // 白名单里的键若已不含 Sekhem,或中文已写出「密码」,就不再需要豁免 —— 留着会替将来的误用背书。
    const stale = [...SEKHEM_PASSWORD_WITHOUT_THE_WORD].filter(
      (k) => !hasSekhem(EGY[k] ?? "") || (ZH[k] ?? "").includes("密码")
    );
    expect(stale).toEqual([]);
  });

  it("助手管理不用 Heri-Tep(殿主)与 Idenu:主 / 备供应商写 Per Sia Wa / Per Sia Sen(Design 2026-10-01)", () => {
    const admin = KEYS.filter((k) => k.startsWith("assist_admin."));
    // 空扫保护:扫到了整个命名空间。
    expect(admin.length).toBeGreaterThan(100);
    expect(admin.filter((k) => /\b(Heri-Tep|Idenu)\b/.test(EGY[k]))).toEqual([]);
    const primary = ["assist_admin.provider.primary", "assist_admin.usage.legend_primary", "assist_admin.try.role_primary"];
    const backup = ["assist_admin.try.role_backup", "assist_admin.usage.legend_backup"];
    expect(primary.filter((k) => EGY[k] !== "Per Sia Wa")).toEqual([]);
    expect(backup.filter((k) => EGY[k] !== "Per Sia Sen")).toEqual([]);
  });

  it("否定一律 Nen:单词 Ma 不出现", () => {
    // 第十四节改写了最后一个非否定的 Ma(escalate_reason_placeholder),白名单随之删除。
    expect(offenders(KEYS, (v) => /\b[Mm]a\b/.test(prose(v)))).toEqual([]);
  });

  it("Ek 只作后缀:前面没有连字符的 Ek 一律拦下(第十六、十七节)", () => {
    // 整词匹配:-Ek 后缀、Djes-Ek、Er-Ek 合法;Ekh 之类的长词不误中。
    expect(BARE_EK.test("Sesh Ek Wenen.")).toBe(true);
    expect(BARE_EK.test("Ek Hemes Em Taui Ky.")).toBe(true);
    expect(BARE_EK.test("Djes-Ek, Er-Ek, Sesh-Ek.")).toBe(false);
    expect(offenders(KEYS, (v) => BARE_EK.test(prose(v)))).toEqual([]);
    // 空扫保护:-Ek 后缀确实在包里。
    expect(KEYS.some((k) => /[A-Za-z]-Ek\b/.test(EGY[k]))).toBe(true);
  });

  it("加载一律 Ini:中文含「加载 / 载入」的键必含 Ini", () => {
    // 第五节把 Khemut、Smen(其实是「定」)、Em Iri(泛指进行中)三种加载写法归一为 Ini。
    // 反过来不守:Ini 本义「取来」,「正在取下一条」「承自前世」这类中文不写加载的键也用它。
    // 目前没有例外,所以不设白名单;真出现一个再加,并照 Sekhem 那条补陈旧检查。
    expect(offenders(KEYS, (v, k) => /加载|载入/.test(ZH[k] ?? "") && !/\bIni\b/.test(prose(v)))).toEqual([]);
  });

  it("每词首字母大写:含小词,连字符复合词的每一段都算", () => {
    // 后置小词 -Ef 以连字符起头,空段不算。
    expect(offenders(KEYS, (_v, k) => words(k).some((w) => w.split("-").filter(Boolean).some((s) => !/^[A-Z]/.test(s))))).toEqual(
      []
    );
  });

  it("技术词放行清单没有陈旧项:每个记号都还原样出现在它的键里", () => {
    const stale = Object.entries(TECHNICAL).flatMap(([k, ts]) =>
      ts.filter((t) => !tokens(k).includes(t)).map((t) => `${k}: ${t}`)
    );
    expect(stale).toEqual([]);
  });

  it("封闭词汇:每个词都在词根 ∪ 小词 ∪ 旧账清单里", () => {
    // 旧账清单(support/egyOffLexicon.json)**手写,不由 EGY_VOCAB_WRITE 生成**。此前这里查的是
    // 登记表 egyVocabulary.json,而登记表由写模式生成:写模式把任何生词记成 lexicon:false,
    // 随后这条就放行了 —— 门禁为它自己要拦的东西背书(2026-09-25 Design 复核时查出 Wetu、Rekhyu、
    // Sheemtet、Heaven 等都是这样进来的)。旧账只许变短:新词要么进定稿词根,要么别用。
    // 空扫保护。第十节换净 125 个旧词、专名词组整体计一词之后,词形从四百多降到 300 上下。
    expect(Object.keys(USAGE).length).toBeGreaterThan(250);
    const unregistered = Object.keys(USAGE).filter((w) => !LEXICON.has(w) && !OFF_LEXICON.has(w));
    expect(unregistered).toEqual([]);
  });

  it("旧账清单没有陈旧项:已不再使用或已进定稿词根的词要删掉", () => {
    expect([...OFF_LEXICON].filter((w) => !(w in USAGE) || LEXICON.has(w))).toEqual([]);
  });

  it("登记表没有已不再使用的词", () => {
    expect(Object.keys(REGISTERED).filter((w) => !(w in USAGE))).toEqual([]);
  });

  it("登记表的次数与词表标记与现状逐条一致(改了文案就重新生成,见上方命令)", () => {
    expect(REGISTERED).toEqual(USAGE);
  });
});
