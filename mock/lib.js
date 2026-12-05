/* 模拟考试: helpers for writing the built-in practice papers, and the step that turns them into exam documents.
   A paper is written as plain strings; build() adds pinyin (papers with py: true), points (100 in total, every
   question worth the same) and checks that every question has an answer. The right option is always written
   first: the exam page shuffles options for every student. */
const path = require("path");
const EC = require("../functions/examcore");

// sections: t is the exam question type, part groups sections on the result page (听力 / 阅读 / 书写 …)
const sec = (t, part, zh, es, items, x = {}) => ({ t, part, zh, es, items, ...x });
// items
const mc = (q, opts, ex) => ({ q, opts, key: 0, ...(ex ? { ex } : {}) });           // choice, right answer first
const ls = (say, opts, q = "", ex) => ({ say, q, opts, key: 0, ...(ex ? { ex } : {}) }); // listen to the device, then choose
const pic = (emo, say, ok) => ({ s: "", emo, say, key: ok ? "V" : "X" });              // 看图听录音判断
const tf = (s, ok, x = {}) => ({ s, key: ok ? "V" : "X", ...x });                    // read and judge
const rmc = (q, opts, ex) => ({ k: "mc", ...mc(q, opts, ex) });                       // a choice under a passage
const rtf = (s, ok) => ({ k: "tf", s, key: ok ? "V" : "X" });
const od = (s, ...alts) => ({ s, ...(alts.length ? { alts } : {}) });                 // 连词成句: words split with /; alts = other right orders
const fl = (s, ans, ex) => ({ s, ans, ...(ex ? { ex } : {}) });                       // 填空: ___ in the sentence

const HAN = /\p{Script=Han}/u;
let PP = null;
// pinyin-pro gives one syllable per character; a few common words get the neutral tone and 儿化 the way textbooks write them
const FIX = { 觉得: "jué de", 时候: "shí hou", 朋友: "péng you", 东西: "dōng xi", 认识: "rèn shi", 关系: "guān xi", 地方: "dì fang", 客气: "kè qi", 意思: "yì si", 知道: "zhī dao", 事情: "shì qing", 舒服: "shū fu", 漂亮: "piào liang", 名字: "míng zi", 先生: "xiān sheng", 妹妹: "mèi mei", 姐姐: "jiě jie", 哥哥: "gē ge", 爸爸: "bà ba", 妈妈: "mā ma", 弟弟: "dì di", 学生: "xué sheng", 休息: "xiū xi", 便宜: "pián yi", 衣服: "yī fu", 喜欢: "xǐ huan", 一点儿: "yì diǎnr", 点儿: "diǎnr", 会儿: "huìr", 哪儿: "nǎr", 这儿: "zhèr", 那儿: "nàr", 玩儿: "wánr", 画儿: "huàr", 聊天儿: "liáo tiānr" };
function pyOf(t) {
  PP = PP || require(path.join(__dirname, "../web/vendor/pinyin-pro.js"));
  const h = String(t || "").replace(/[^\p{Script=Han}]/gu, ""); if (!h) return "";
  const out = PP.pinyin(h, { type: "array" }), chars = [...h];
  for (const [w, p] of Object.entries(FIX).sort((a, b) => b[0].length - a[0].length)) {
    let i = h.indexOf(w);
    while (i >= 0) { const ps = p.split(" "), n = [...w].length, start = [...h.slice(0, i)].length;
      // 儿化 joins two characters into one syllable: the 儿 keeps an empty slot so every character still has one
      if (ps.length === n) ps.forEach((x, k) => out[start + k] = x); else if (w.endsWith("儿")) { ps.forEach((x, k) => out[start + k] = x); out[start + n - 1] = "\u200b"; }
      i = h.indexOf(w, i + w.length); }
  }
  return out.join(" ");
}
// "得|de" sets the pinyin by hand (a single 多音字 as an option)
const zz = (t, py) => { const m = /^(\p{Script=Han}+)\|([a-zāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü ]+)$/iu.exec(t); if (m) return py ? { t: m[1], p: m[2] } : m[1]; return py && HAN.test(t) ? { t, p: pyOf(t) } : t; };

function build(src) {
  const p = JSON.parse(JSON.stringify(src)), py = !!p.py, N = p.secs.reduce((a, s) => a + s.items.length, 0), bad = [];
  let given = 0;
  p.secs.forEach((s, si) => {
    s.pts = si === p.secs.length - 1 ? Math.round((100 - given) * 100) / 100 : Math.round(100 * s.items.length / N * 100) / 100; given += s.pts;
    if (s.pass) s.pass = zz(s.pass, py);
    s.items.forEach((it, ii) => {
      const k = EC.kindOf(s, it), w = `${p.id} ${si + 1}.${ii + 1}`;
      for (const f of ["q", "s"]) if (typeof it[f] === "string") it[f] = zz(it[f], py);
      if (it.opts) { it.opts = it.opts.map(o => zz(String(o), py)); const v = it.opts.map(EC.optVal); if (new Set(v).size !== v.length || v.some(x => !x)) bad.push(`${w}: options repeat or are empty`); if (v.length < 2) bad.push(`${w}: needs 2+ options`); }
      if ((k === "listen") && !it.say) bad.push(`${w}: listening without text`);
      if (k === "order" && EC.tiles(it.s).length < 2) bad.push(`${w}: split the sentence with /`);
      if (k === "fill" && (!EC.BLANK.test(EC.Z(it.s).t) || !String(it.ans || "").trim())) bad.push(`${w}: blank or answer missing`);
      if (s.t === "tf" && !it.say && !s.say && !it.s && !it.emo) bad.push(`${w}: empty`);
    });
  });
  // marking the right answers has to give full marks
  const ans = {}; p.secs.forEach((s, si) => { ans[si] = {}; s.items.forEach((it, ii) => { const k = EC.kindOf(s, it);
    ans[si][ii] = k === "mc" || k === "listen" ? EC.optVal(EC.optsOf(it)[it.key]) : k === "tf" ? it.key : k === "order" ? EC.tiles(it.s) : k === "fill" ? EC.fillAns(it) : String(it.ans || "").split(";")[0]; }); });
  const g = EC.grade(p, "check", ans);
  if (Math.abs(g.autoTot - 100) > 0.05 || g.manMax) bad.push(`${p.id}: right answers give ${g.autoTot}/${g.max}`);
  if (bad.length) throw new Error("Mock paper problems:\n" + bad.join("\n"));
  return { ...p, title: p.title || `${p.group} ${p.name}`, maxLeave: 99, plays: p.plays ?? 2, n: N };
}
// every paper, in the order the list shows them
const FILES = ["hsk1-1", "hsk2-1", "hsk3-1", "csca-zh-1", "csca-zhsci-1", "csca-math-1", "csca-phys-1", "csca-chem-1"];
function papers() { return FILES.filter(f => { try { require.resolve(`./${f}`); return true; } catch { return false; } }).map(f => build(require(`./${f}`))); }
module.exports = { sec, mc, ls, pic, tf, rmc, rtf, od, fl, build, papers };
