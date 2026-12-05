/* Online exams: what a student is shown and how answers are marked. Shared by the Cloud Functions
   (which mark the real exam) and the exam page (which uses it only for a teacher's preview).
   An exam is a list of sections (secs); each section has one question type and its items. */
(function (root, make) { if (typeof module === "object" && module.exports) module.exports = make(); else root.ExamCore = make(); })(this, function () {
  // what each type asks of the student; auto = marked by the system, photo = answered on paper and photographed
  const TYPES = {
    listen: { auto: true }, tf: { auto: true }, mc: { auto: true }, order: { auto: true }, match: { auto: true },
    text: { auto: true }, line: { auto: true }, fill: { auto: true }, read: { auto: true }, write: { hand: true }, draw: { hand: true },
  };
  // 画画 and 抄写 are done on paper and photographed, or (online: true) drawn on the screen
  const isPhoto = s => !!TYPES[s.t]?.hand && !s.online;
  const LETTERS = "ABCDEFGHIJKLMNOP";
  // a fixed shuffle per student, so a page reload shows the same order and the server can mark it
  const hash = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
  const rng = seed => { let a = hash(seed); return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
  const perm = (n, seed) => { const r = rng(seed), p = [...Array(n).keys()]; for (let i = n - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [p[i], p[j]] = [p[j], p[i]]; } return p; };
  const Z = v => (v && typeof v === "object" ? { t: String(v.t || ""), p: String(v.p || "") } : { t: String(v || ""), p: "" });
  // an option of a choice question: words, a picture, or both; a picture-only option is answered as "img:<id>"
  const ZO = v => ({ ...Z(v), img: v && typeof v === "object" && v.img ? String(v.img) : "" });
  const optVal = o => (o = ZO(o), o.t || (o.img ? "img:" + o.img : ""));
  const optsOf = it => (it.opts || []).map(ZO);
  const tiles = s => Z(s).t.split(/[\/／]/).map(x => x.trim()).filter(Boolean);
  // the pinyin of a sentence split the same way as its words, so each tile keeps its own pinyin
  function tilesPy(s) {
    const z = Z(s), py = z.p.trim().split(/\s+/).filter(Boolean), out = []; let k = 0;
    for (const w of tiles(z)) { const n = [...w].filter(ch => /\p{Script=Han}/u.test(ch)).length; out.push({ t: w, p: py.slice(k, k + n).join(" ") }); k += n; }
    return out;
  }
  // typed answers: compare without spaces, punctuation, tone marks or case, so "Wǒ māma de ěrduo dà。" equals "wo mama de erduo da"
  const norm = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ü/g, "v").toLowerCase().replace(/[\s.,，。!！?？、;；:："'“”‘’()（）\-]/g, "");
  // 填空: blanks are written as ___ in the sentence; answers for several blanks are split with |, alternatives with ;
  const BLANK = /_{2,}/;
  const blanks = s => Math.max(1, Z(s).t.split(BLANK).length - 1);
  const alts = (v, extra) => String(v || "").split(/[;；\n]/).concat(extra || []).map(norm).filter(Boolean);
  const fillAns = it => String(it.ans || "").split(/[|｜]/);
  // 阅读理解 holds a passage and questions of several kinds
  const READ_KINDS = ["mc", "tf", "fill", "text"];
  const kindOf = (s, it) => s.t === "read" ? (READ_KINDS.includes(it.k) ? it.k : "mc") : s.t;
  const ptsOf = sec => Math.max(0, Number(sec.pts) || 0);
  const r2 = x => Math.round(x * 100) / 100;

  // the exam as the student sees it: no answers, options in this student's order
  function forStudent(exam, seed) {
    return {
      title: exam.title || "", label: exam.label || "", minutes: exam.minutes || 0, plays: exam.plays ?? 2, maxLeave: exam.maxLeave ?? 3, rate: Number(exam.rate) || 0,
      secs: (exam.secs || []).map((s, si) => {
        const o = { t: s.t, es: s.es || "", zh: s.zh || "", pts: ptsOf(s), audio: s.audio || "" }, items = s.items || [];
        if (Z(s.pass).t || s.pimg) { o.pass = Z(s.pass); o.pimg = s.pimg || ""; }
        // say: text read aloud by the device instead of a recording; emo: an emoji used as the picture (mock papers)
        const media = it => ({ ...(it.say ? { say: String(it.say) } : {}), ...(it.emo ? { emo: String(it.emo) } : {}) });
        const mcOf = (it, ii) => { const op = optsOf(it).filter(x => x.t || x.img), p = perm(op.length, `${seed}|${si}|${ii}`); return { q: Z(it.q), audio: it.audio || "", img: it.img || "", ...media(it), opts: p.map(j => op[j]) }; };
        // 看图判断 / 看图回答: a question may carry a picture; a question with no reference answer gets a big box (作文)
        const tfOf = it => ({ s: Z(it.s), img: it.img || "", ...media(it) }), txtOf = it => ({ q: Z(it.q), hint: it.hint || "", img: it.img || "", ...media(it), long: !String(it.ans || "").trim() });
        if (s.say) o.say = String(s.say);
        if (s.part) o.part = String(s.part);
        if (s.t === "listen" || s.t === "mc") o.items = items.map(mcOf);
        else if (s.t === "tf") o.items = items.map(tfOf);
        else if (s.t === "order") o.items = items.map((it, ii) => { const ts = tilesPy(it.s), p = perm(ts.length, `${seed}|${si}|${ii}`); return { tiles: p.map(j => ts[j]) }; });
        else if (s.t === "text") o.items = items.map(txtOf);
        else if (s.t === "match") { const p = perm(items.length, `${seed}|${si}`); o.legend = items.map((it, i) => ({ k: LETTERS[i], w: Z(it.w) })); o.pics = p.map(j => items[j].img || ""); }
        else if (s.t === "line") { const p = perm(items.length, `${seed}|${si}`); o.left = items.map(it => ({ w: Z(it.a), img: it.aimg || "" })); o.right = p.map(j => ({ w: Z(items[j].b), img: items[j].bimg || "" })); }
        else if (s.t === "write") o.items = items.map(it => ({ ch: String(it.ch || ""), p: String(it.p || ""), es: it.es || "" }));
        else if (s.t === "draw") o.items = items.map(it => ({ w: Z(it.w) }));
        else if (s.t === "fill") { o.items = items.map(it => ({ s: Z(it.s), n: blanks(it.s) })); const b = String(s.bank || "").split(/[\s,，、;；]+/).filter(Boolean); if (b.length) { const p = perm(b.length, `${seed}|${si}|bank`); o.bank = p.map(j => b[j]); } }
        else if (s.t === "read") o.items = items.map((it, ii) => { const k = kindOf(s, it); return k === "mc" ? { k, ...mcOf(it, ii) } : k === "tf" ? { k, ...tfOf(it) } : k === "fill" ? { k, s: Z(it.s), n: blanks(it.s) } : { k, ...txtOf(it) }; });
        if (TYPES[s.t]?.hand) o.online = !!s.online;
        return o;
      }),
    };
  }
  // one answer per item: ans[si][ii] (for match: ans[si][position on screen] = letter)
  function itemOk(exam, seed, si, ii, a) {
    const s = exam.secs[si], it = (s.items || [])[ii];
    if (a == null || a === "" || !it) return false;
    const k = kindOf(s, it);
    if (k === "listen" || k === "mc") { const o = optsOf(it)[+it.key]; return !!o && optVal(o) === a; }
    if (k === "tf") return it.key === a;
    // alts: other word orders that are also right
    if (k === "order") return Array.isArray(a) && [it.s, ...(it.alts || [])].some(x => tiles(x).join("") === a.join(""));
    if (k === "text") return alts(it.ans, it.ansPy).includes(norm(a));
    // every blank has to be right (ansPy holds one "a;b" string per blank, as Firestore keeps no nested arrays)
    if (k === "fill") { const want = fillAns(it); if (!Array.isArray(a)) a = [a]; return want.length >= blanks(it.s) && want.every((w, n) => alts(w, String((it.ansPy || [])[n] || "").split(";")).includes(norm(a[n]))); }
    if (s.t === "match") { const p = perm(s.items.length, `${seed}|${si}`); return a === LETTERS[p[ii]]; }
    // 连线: the answer for left item ii is the position of the right item it was joined to
    if (s.t === "line") { const p = perm(s.items.length, `${seed}|${si}`); return p[+a] === ii; }
    return false;
  }
  // a typed answer with no reference answer is left for the teacher
  // in 填空 and 阅读理解 one question without an answer is enough for the teacher to mark the section
  const noKey = (k, it) => (k === "text" || k === "fill") && !String(it.ans || "").replace(/[|｜]/g, "").trim();
  const manualSec = s => !!TYPES[s.t]?.hand || (s.t === "text" && !(s.items || []).some(it => String(it.ans || "").trim())) || ((s.t === "fill" || s.t === "read") && (s.items || []).some(it => noKey(kindOf(s, it), it)));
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
  // a drawing is kept as its strokes: "c|x,y x,y …;c|…" on a 300×300 board (c = colour number)
  const strokes = v => String(v || "").split(";").filter(Boolean).map(t => { const [c, pts] = t.includes("|") ? t.split("|") : ["0", t]; return { c: +c || 0, pts: pts.trim().split(" ").map(q => q.split(",").map(Number)).filter(q => q.length === 2 && q.every(Number.isFinite)) }; });
  const INK = ["#1d2621", "#c0392b", "#1f6fd1", "#1e8a4c", "#e08a00"];
  const svgOf = (v, grid, ghost) => `<svg viewBox="0 0 300 300" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;background:#fff;border-radius:6px">${grid ? `<rect x="1" y="1" width="298" height="298" fill="none" stroke="#e3a9a9" stroke-width="2"/><path d="M150 0V300M0 150H300" stroke="#e3a9a9" stroke-dasharray="6 6"/>` : ""}${ghost ? `<text x="150" y="228" font-size="230" text-anchor="middle" fill="#f1d3d3" font-family="KaiTi,STKaiti,serif">${String(ghost).replace(/[<&]/g, "")}</text>` : ""}${strokes(v).map(k => k.pts.length === 1 ? `<circle cx="${k.pts[0][0]}" cy="${k.pts[0][1]}" r="${grid ? 5 : 3}" fill="${INK[k.c] || INK[0]}"/>` : `<polyline points="${k.pts.map(q => q.join(",")).join(" ")}" fill="none" stroke="${INK[k.c] || INK[0]}" stroke-width="${grid ? 10 : 5}" stroke-linecap="round" stroke-linejoin="round"/>`).join("")}</svg>`;
  return { ZO, optVal, optsOf, TYPES, READ_KINDS, kindOf, blanks, fillAns, BLANK, isPhoto, strokes, svgOf, INK, LETTERS, Z, tiles, tilesPy, norm, perm, forStudent, grade, itemOk, manualSec, startMs, endMs };
});
