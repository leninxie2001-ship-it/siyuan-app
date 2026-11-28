/* Online exams: what a student is shown and how answers are marked. Shared by the Cloud Functions
   (which mark the real exam) and the exam page (which uses it only for a teacher's preview).
   An exam is a list of sections (secs); each section has one question type and its items. */
(function (root, make) { if (typeof module === "object" && module.exports) module.exports = make(); else root.ExamCore = make(); })(this, function () {
  // what each type asks of the student; auto = marked by the system, photo = answered on paper and photographed
  const TYPES = {
    listen: { auto: true }, tf: { auto: true }, mc: { auto: true }, order: { auto: true }, match: { auto: true },
    text: { auto: true }, write: { photo: true }, draw: { photo: true },
  };
  const LETTERS = "ABCDEFGHIJKLMNOP";
  // a fixed shuffle per student, so a page reload shows the same order and the server can mark it
  const hash = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
  const rng = seed => { let a = hash(seed); return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
  const perm = (n, seed) => { const r = rng(seed), p = [...Array(n).keys()]; for (let i = n - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [p[i], p[j]] = [p[j], p[i]]; } return p; };
  const Z = v => (v && typeof v === "object" ? { t: String(v.t || ""), p: String(v.p || "") } : { t: String(v || ""), p: "" });
  const tiles = s => Z(s).t.split(/[\/／]/).map(x => x.trim()).filter(Boolean);
  // the pinyin of a sentence split the same way as its words, so each tile keeps its own pinyin
  function tilesPy(s) {
    const z = Z(s), py = z.p.trim().split(/\s+/).filter(Boolean), out = []; let k = 0;
    for (const w of tiles(z)) { const n = [...w].filter(ch => /\p{Script=Han}/u.test(ch)).length; out.push({ t: w, p: py.slice(k, k + n).join(" ") }); k += n; }
    return out;
  }
  // typed answers: compare without spaces, punctuation, tone marks or case, so "Wǒ māma de ěrduo dà。" equals "wo mama de erduo da"
  const norm = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ü/g, "v").toLowerCase().replace(/[\s.,，。!！?？、;；:："'“”‘’()（）\-]/g, "");
  const ptsOf = sec => Math.max(0, Number(sec.pts) || 0);
  const r2 = x => Math.round(x * 100) / 100;

  // the exam as the student sees it: no answers, options in this student's order
  function forStudent(exam, seed) {
    return {
      title: exam.title || "", label: exam.label || "", minutes: exam.minutes || 0, plays: exam.plays ?? 2, maxLeave: exam.maxLeave ?? 3,
      secs: (exam.secs || []).map((s, si) => {
        const o = { t: s.t, es: s.es || "", zh: s.zh || "", pts: ptsOf(s), audio: s.audio || "" }, items = s.items || [];
        if (s.t === "listen" || s.t === "mc") o.items = items.map((it, ii) => { const op = (it.opts || []).map(Z).filter(x => x.t), p = perm(op.length, `${seed}|${si}|${ii}`); return { q: Z(it.q), audio: it.audio || "", opts: p.map(j => op[j]) }; });
        else if (s.t === "tf") o.items = items.map(it => ({ s: Z(it.s) }));
        else if (s.t === "order") o.items = items.map((it, ii) => { const ts = tilesPy(it.s), p = perm(ts.length, `${seed}|${si}|${ii}`); return { tiles: p.map(j => ts[j]) }; });
        else if (s.t === "text") o.items = items.map(it => ({ q: Z(it.q), hint: it.hint || "" }));
        else if (s.t === "match") { const p = perm(items.length, `${seed}|${si}`); o.legend = items.map((it, i) => ({ k: LETTERS[i], w: Z(it.w) })); o.pics = p.map(j => items[j].img || ""); }
        else if (s.t === "write") o.items = items.map(it => ({ ch: String(it.ch || ""), p: String(it.p || ""), es: it.es || "" }));
        else if (s.t === "draw") o.items = items.map(it => ({ w: Z(it.w) }));
        return o;
      }),
    };
  }
  // one answer per item: ans[si][ii] (for match: ans[si][position on screen] = letter)
  function itemOk(exam, seed, si, ii, a) {
    const s = exam.secs[si], it = (s.items || [])[ii];
    if (a == null || a === "") return false;
    if (s.t === "listen" || s.t === "mc") { const op = (it.opts || []).map(Z); return op[+it.key]?.t === a; }
    if (s.t === "tf") return it.key === a;
    if (s.t === "order") return Array.isArray(a) && a.join("") === tiles(it.s).join("");
    if (s.t === "text") { const ok = String(it.ans || "").split(/[;；\n]/).concat(it.ansPy || []).map(norm).filter(Boolean); return ok.includes(norm(a)); }
    if (s.t === "match") { const p = perm(s.items.length, `${seed}|${si}`); return a === LETTERS[p[ii]]; }
    return false;
  }
  // a typed answer with no reference answer is left for the teacher
  const manualSec = s => TYPES[s.t]?.photo || (s.t === "text" && !(s.items || []).some(it => String(it.ans || "").trim()));
  function grade(exam, seed, ans) {
    const auto = {}, marks = {}; let autoTot = 0, autoMax = 0, manMax = 0;
    (exam.secs || []).forEach((s, si) => {
      if (manualSec(s)) { manMax += ptsOf(s); return; }
      const n = s.t === "match" ? (s.items || []).length : (s.items || []).length; if (!n) return;
      const got = (ans || {})[si] || {}; let ok = 0; marks[si] = [];
      for (let ii = 0; ii < n; ii++) { const y = itemOk(exam, seed, si, ii, got[ii]); marks[si].push(y); if (y) ok++; }
      auto[si] = r2(ptsOf(s) * ok / n); autoTot += auto[si]; autoMax += ptsOf(s);
    });
    return { auto, marks, autoTot: r2(autoTot), autoMax: r2(autoMax), manMax: r2(manMax), max: r2(autoMax + manMax) };
  }
  // the exam's start and end as times, in Ecuador (UTC-5, no daylight saving)
  const startMs = e => Date.parse(`${e.date}T${e.start || "00:00"}:00-05:00`);
  const endMs = e => startMs(e) + (Number(e.minutes) || 0) * 60000;
  return { TYPES, LETTERS, Z, tiles, tilesPy, norm, perm, forStudent, grade, itemOk, manualSec, startMs, endMs };
});
