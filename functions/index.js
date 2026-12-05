// Account management for the Siyuan system. Passwords live only in Firebase Authentication;
// the role, username and on/off state ride on the sign-in as custom claims, which the security rules read.
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

initializeApp();
const auth = getAuth(), db = getFirestore();
const ID_RE = /^[a-z0-9._-]{2,32}$/, ROLES = ["owner", "staff", "edu", "teacher"];
const email = u => `${u}@users.siyuan.local`;
const fail = (code, msg) => { throw new HttpsError(code, msg); };
const checkPw = pw => { if (typeof pw !== "string" || pw.length < 6) fail("invalid-argument", "El contraseña debe tener al menos 6 caracteres / 密码至少 6 位"); };
const userFor = async u => { try { return await auth.getUserByEmail(email(u)); } catch (e) { if (e.code === "auth/user-not-found") return null; throw e; } };
const needOwner = req => { const t = req.auth?.token; if (!t || t.role !== "owner" || t.active !== true) fail("permission-denied", "Solo el administrador general / 只有总管理员可以"); return t; };
const opts = { region: "us-central1", cors: true };

// The very first owner. Works once: after meta/owner exists it refuses.
exports.bootstrap = onCall(opts, async req => {
  const { uname, name, pw } = req.data || {};
  if (!ID_RE.test(uname || "")) fail("invalid-argument", "username");
  checkPw(pw);
  const ref = db.doc("meta/owner");
  await db.runTransaction(async tx => { if ((await tx.get(ref)).exists) fail("already-exists", "Ya está configurado / 已经设置过了"); tx.set(ref, { uname, at: new Date().toISOString() }); });
  let u;
  try {
    u = await userFor(uname);
    if (u) await auth.updateUser(u.uid, { password: pw, disabled: false, displayName: name || uname });
    else u = await auth.createUser({ email: email(uname), password: pw, displayName: name || uname });
  } catch (e) { await ref.delete(); fail("internal", e.message); }
  await auth.setCustomUserClaims(u.uid, { role: "owner", uname, active: true });
  const now = new Date().toISOString();
  await db.doc(`accounts/${uname}`).set({ name: name || uname, role: "owner", active: true, scores: true, uid: u.uid, createdAt: now, updatedAt: now }, { merge: true });
  return { ok: true };
});

// Create or change an account: name, role, on/off, and (optionally) a new password.
exports.saveAccount = onCall(opts, async req => {
  const t = needOwner(req);
  const { uname, isNew, name, role, active, scores, pw, teacherId } = req.data || {};
  if (!ID_RE.test(uname || "")) fail("invalid-argument", "username");
  if (!ROLES.includes(role)) fail("invalid-argument", "role");
  if (pw) checkPw(pw);
  // a teacher account is tied to one name in the teacher list: it sees that teacher's classes only
  // other accounts (e.g. 教务) may also be linked to a teacher when that person teaches too; the owner role never is
  const wantT = role === "teacher" || (role !== "owner" && !!teacherId);
  if (wantT && (typeof teacherId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(teacherId) || !(await db.doc(`teachers/${teacherId}`).get()).exists)) fail("invalid-argument", "Elige el profesor de esta cuenta / 请选择这个账号对应的老师");
  const ref = db.doc(`accounts/${uname}`), cur = await ref.get();
  if (isNew && cur.exists) fail("already-exists", "Ese usuario ya existe / 这个用户名已经有了");
  const self = uname === t.uname, rl = self ? "owner" : role, on = self ? true : !!active, tid = rl !== "owner" && wantT ? teacherId : null;
  if (!(rl === "owner" && on)) {
    const owners = await db.collection("accounts").where("role", "==", "owner").get();
    if (!owners.docs.some(d => d.id !== uname && d.data().active !== false)) fail("failed-precondition", "Debe quedar un administrador general activo / 至少要保留一个在用的总管理员");
  }
  let u = await userFor(uname);
  if (!u) {
    if (!pw) fail("failed-precondition", "Ponle una contraseña a esta cuenta / 这个账号还没有密码，请设一个");
    u = await auth.createUser({ email: email(uname), password: pw, displayName: name || uname, disabled: !on });
  } else await auth.updateUser(u.uid, { ...(pw ? { password: pw } : {}), displayName: name || uname, disabled: !on });
  const old = u.customClaims || {};
  await auth.setCustomUserClaims(u.uid, { role: rl, uname, active: on, ...(tid ? { tid } : {}) });
  // a changed role, teacher link, a stop or a new password signs that person out everywhere
  if (!self && (old.role !== rl || old.active !== on || (old.tid || null) !== tid || pw)) await auth.revokeRefreshTokens(u.uid);
  const now = new Date().toISOString();
  await ref.set({ name: name || uname, role: rl, active: on, scores: rl === "owner" || (rl !== "teacher" && !!scores), teacherId: tid || FieldValue.delete(), ...(pw ? { mustChangePw: !self } : {}), uid: u.uid, updatedAt: now, ...(cur.exists ? {} : { createdAt: now, createdBy: t.uname }) }, { merge: true });
  return { ok: true };
});

exports.deleteAccount = onCall(opts, async req => {
  const t = needOwner(req);
  const { uname } = req.data || {};
  if (!ID_RE.test(uname || "") || uname === t.uname) fail("invalid-argument", "username");
  const u = await userFor(uname);
  if (u) await auth.deleteUser(u.uid);
  await db.doc(`accounts/${uname}`).delete();
  return { ok: true };
});

/* ---------- online exams: students have no account; they open an exam with the code their teacher gives them ---------- */
const { getStorage } = require("firebase-admin/storage");
const crypto = require("crypto");
const EC = require("./examcore");
const examOpts = { ...opts, maxInstances: 20 };
// the same bucket the web pages use for photos (web/config.js)
const BUCKET = "siyuan-academia.firebasestorage.app";
const GRACE = 90 * 1000; // a save that left the student's computer just before the end still counts
const okCode = c => typeof c === "string" && /^\d{6}$/.test(c);
const okDev = d => typeof d === "string" && /^[a-z0-9]{8,40}$/.test(d);
async function codeInfo(code) {
  if (!okCode(code)) fail("not-found", "Código incorrecto / 考试码不对");
  const c = await db.doc(`examcodes/${code}`).get(); if (!c.exists) fail("not-found", "Código incorrecto / 考试码不对");
  const cd = c.data(), ex = await db.doc(`exams/${cd.examId}`).get(); if (!ex.exists) fail("not-found", "Código incorrecto / 考试码不对");
  return { cd, exam: { id: ex.id, ...ex.data() }, ref: db.doc(`attempts/${cd.examId}_${cd.sid}`) };
}
const photoList = a => (a.photos || []).map(p => ({ id: p.id, at: p.at }));
const view = (a, exam) => ({ ans: a.ans || {}, leaves: a.leaves || 0, plays: a.plays || {}, cur: a.cur || 0, locked: !!a.locked, photos: photoList(a), deadline: deadlineOf(a, exam) });
async function finish(ref, a, exam, reason) {
  const g = EC.grade(exam, a.seed, a.ans || {}), now = new Date().toISOString();
  const man = a.man || {}, manTot = Object.values(man).reduce((x, y) => x + (Number(y) || 0), 0);
  await ref.update({ status: "done", reason, submittedAt: now, auto: g.auto, marks: g.marks, autoTot: g.autoTot, total: Math.round((g.autoTot + manTot) * 100) / 100, max: g.max });
}
// the end of this student's exam: the exam's own end, plus any extra minutes the teacher gave
const deadlineOf = (a, exam) => EC.endMs(exam) + (a.extra || 0) * 60000;

exports.examOpen = onCall(examOpts, async req => {
  const { code, dev } = req.data || {}; if (!okDev(dev)) fail("invalid-argument", "dev");
  const { cd, exam, ref } = await codeInfo(code), now = Date.now();
  if (exam.status !== "published") fail("failed-precondition", "Este examen no está abierto / 这个考试现在没有开放");
  if (now < EC.startMs(exam) - 5 * 60000) fail("failed-precondition", `El examen empieza el ${exam.date} a las ${exam.start} / 考试 ${exam.date} ${exam.start} 开始`);
  let snap = await ref.get(), a = snap.data();
  if (a?.status === "done") return { done: true, name: cd.name || "", title: exam.title || "" };
  if (!a) {
    if (now > EC.endMs(exam)) fail("failed-precondition", "El examen ya terminó / 考试已经结束");
    a = { examId: exam.id, sid: cd.sid, name: cd.name || "", code, teacherId: exam.teacherId || "", dev, seed: crypto.randomBytes(8).toString("hex"), upTok: crypto.randomBytes(9).toString("hex"), status: "doing", openedAt: new Date(now).toISOString(), seenAt: new Date(now).toISOString(), ans: {}, leaves: 0, plays: {}, cur: 0, photos: [], extra: 0 };
    await db.runTransaction(async tx => { const s = await tx.get(ref); if (s.exists) { a = s.data(); return; } tx.set(ref, a); });
  }
  if (a.status === "done") return { done: true, name: cd.name || "", title: exam.title || "" };
  // one code, one computer: a second device is refused until the teacher lets it in
  if (a.dev && a.dev !== dev) fail("permission-denied", "Este código ya está abierto en otra computadora. Pide a tu profesor que la autorice. / 这个考试码已经在另一台电脑上打开了，请老师在监考页面放行。");
  if (!a.dev) { a.dev = dev; await ref.update({ dev }); }
  if (now > deadlineOf(a, exam) + GRACE) { await finish(ref, a, exam, "time"); return { done: true, name: cd.name || "", title: exam.title || "" }; }
  return { name: cd.name || "", exam: EC.forStudent(exam, a.seed), att: view(a, exam), now, up: `${code}.${a.upTok}` };
});

// answers are saved as the student goes; once the photo step starts the written answers are locked
exports.examSave = onCall(examOpts, async req => {
  const { code, dev, ans, leaves, plays, cur, lock } = req.data || {};
  const { exam, ref } = await codeInfo(code), snap = await ref.get(); if (!snap.exists) fail("not-found", "attempt");
  const a = snap.data(), now = Date.now();
  if (a.status === "done") return { done: true };
  if (a.dev !== dev) fail("permission-denied", "Este código está abierto en otra computadora / 这个考试码在另一台电脑上");
  const up = { seenAt: new Date(now).toISOString() };
  if (ans && typeof ans === "object" && !a.locked && now <= deadlineOf(a, exam) + GRACE && JSON.stringify(ans).length < 700000) up.ans = ans;
  if (Number.isInteger(leaves) && leaves > (a.leaves || 0)) up.leaves = Math.min(leaves, 99);
  if (plays && typeof plays === "object" && JSON.stringify(plays).length < 4000) up.plays = plays;
  if (Number.isInteger(cur)) up.cur = cur;
  if (lock) up.locked = true;
  await ref.update(up); Object.assign(a, up);
  if ((a.leaves || 0) >= (exam.maxLeave ?? 3)) { await finish(ref, a, exam, "leave"); return { done: true, reason: "leave" }; }
  if (now > deadlineOf(a, exam) + GRACE) { await finish(ref, a, exam, "time"); return { done: true, reason: "time" }; }
  return { att: view(a, exam), now };
});

exports.examSubmit = onCall(examOpts, async req => {
  const { code, dev, reason } = req.data || {};
  const { exam, ref } = await codeInfo(code), snap = await ref.get(); if (!snap.exists) fail("not-found", "attempt");
  const a = snap.data(); if (a.status === "done") return { done: true };
  if (a.dev !== dev) fail("permission-denied", "Este código está abierto en otra computadora / 这个考试码在另一台电脑上");
  await finish(ref, a, exam, ["time", "leave"].includes(reason) ? reason : "student");
  return { done: true };
});

// the phone page: the QR code carries the exam code and a secret that only this student's exam screen shows
async function upInfo(tok) {
  const [code, t] = String(tok || "").split(".");
  const { cd, exam, ref } = await codeInfo(code), snap = await ref.get();
  if (!snap.exists || !t || snap.data().upTok !== t) fail("permission-denied", "Este código QR no es válido / 二维码无效");
  const a = snap.data(), open = a.status !== "done" && Date.now() <= deadlineOf(a, exam) + GRACE;
  return { cd, exam, ref, a, open };
}
exports.examPhotoInfo = onCall(examOpts, async req => {
  const { cd, exam, a, open } = await upInfo((req.data || {}).tok);
  return { name: cd.name || "", title: exam.title || "", open, photos: photoList(a) };
});
exports.examPhoto = onCall({ ...examOpts, memory: "512MiB" }, async req => {
  const { tok, img, del } = req.data || {};
  const { ref, a, open } = await upInfo(tok);
  if (!open) fail("failed-precondition", "Ya no se pueden subir fotos / 已经不能上传照片了");
  if (del) { await ref.update({ photos: (a.photos || []).filter(p => p.id !== del) }); return { ok: true }; }
  if ((a.photos || []).length >= 12) fail("resource-exhausted", "Máximo 12 fotos / 最多 12 张照片");
  const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(img || ""); if (!m) fail("invalid-argument", "img");
  const buf = Buffer.from(m[2], "base64"); if (buf.length > 6 * 1024 * 1024) fail("invalid-argument", "La foto es muy grande / 照片太大");
  const id = crypto.randomBytes(16).toString("hex");
  await getStorage().bucket(BUCKET).file(`assets/${id}`).save(buf, { contentType: `image/${m[1]}`, metadata: { cacheControl: "private,max-age=31536000" } });
  await ref.update({ photos: FieldValue.arrayUnion({ id, at: new Date().toISOString() }) });
  return { ok: true, id };
});

/* ---------- 分级考试 online: the office sends a link (nivel.html?c=code) to one lead or student; the page gets the
   questions with the options shuffled here, sends back one level's answers at a time, and only this side knows which
   option is right. The result goes to the person (and to their lead or student, so both stay the same) as "pending"
   until the office confirms the level. ---------- */
const PC = require("./placecore");
const shufDigits = n => { const a = [...Array(n).keys()]; for (let i = n - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a.join(""); };
const ecDay = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Guayaquil" }).format(new Date());
async function placeCode(code) {
  if (!okCode(code)) fail("not-found", "Código incorrecto / 链接不对");
  const ref = db.doc(`placecodes/${code}`), s = await ref.get(); if (!s.exists) fail("not-found", "Este enlace no existe / 这个链接不存在");
  return { ref, c: s.data() };
}
exports.placeOpen = onCall(examOpts, async req => {
  const { code } = req.data || {};
  let { ref, c } = await placeCode(code);
  if (c.doneAt) return { done: true, name: c.name || "" };
  if (!c.perm) {
    if ((c.exp || "") < new Date().toISOString()) fail("failed-precondition", "Este enlace ya venció. Pide uno nuevo a la academia. / 链接已过期，请向学校要一个新的。");
    await db.runTransaction(async tx => {
      const s = await tx.get(ref); c = s.data(); if (c.perm) return;
      c = { ...c, perm: PC.PLACE.flatMap(st => st.qs.map(q => shufDigits(q.o.length))), startedAt: new Date().toISOString(), stages: [], answers: [] };
      tx.update(ref, { perm: c.perm, startedAt: c.startedAt, stages: [], answers: [] });
    });
  }
  let k = 0;
  const qs = PC.PLACE.map(st => ({ n: st.n, qs: st.qs.map(q => { const p = c.perm[k++]; return { k: q.k, q: q.q, ...(q.t ? { t: q.t } : {}), o: [...p].map(d => q.o[+d]) }; }) }));
  return { name: c.name || "", stage: (c.stages || []).length, qs, khint: PC.KHINT };
});
// one level's answers (picks are the shown positions, -1 = "no sé"); stop ends the test early with what was answered
exports.placeAnswer = onCall(examOpts, async req => {
  const { code, stage, picks, stop } = req.data || {};
  if (!okCode(code)) fail("not-found", "Código incorrecto / 链接不对");
  const ref = db.doc(`placecodes/${code}`);
  if (!Array.isArray(picks) || picks.length > 6 || !picks.every(p => Number.isInteger(p) && p >= -1 && p <= 3) || (!stop && picks.length !== 6)) fail("invalid-argument", "picks");
  return db.runTransaction(async tx => {
    const c = (await tx.get(ref)).data(); if (!c) fail("not-found", "Este enlace no existe / 这个链接不存在");
    if (c.doneAt) return { done: true };
    if (!c.perm) fail("failed-precondition", "open");
    const stages = c.stages || [], answers = c.answers || [];
    if (stage !== stages.length) return { stage: stages.length };
    const st = PC.PLACE[stage]; if (!st) fail("invalid-argument", "stage");
    let ok = 0;
    picks.forEach((p, i) => { const per = c.perm[stage * 6 + i], orig = p >= 0 ? +per[p] : -1, good = orig === 0; ok += good; answers.push({ n: st.n, q: i, pick: orig, ok: good }); });
    if (picks.length) stages.push({ n: st.n, ok });
    const pass = picks.length === 6 && ok >= PC.PASS, done = !!stop || !pass || stage + 1 >= PC.PLACE.length, now = new Date().toISOString();
    if (!done) { tx.update(ref, { stages, answers }); return { pass, next: stage + 1 }; }
    const rec = { date: ecDay(), at: c.startedAt, doneAt: now, by: "online", online: true, code, stages, answers, suggested: PC.suggest(stages), level: "", oral: "", note: "", pending: true };
    // the person and the same person on the other side (the lead's student, or the student's leads)
    const refs = [];
    if (["leads", "students"].includes(c.col) && c.id) {
      const me = db.doc(`${c.col}/${c.id}`), ms = await tx.get(me);
      if (ms.exists) {
        refs.push(me);
        if (c.col === "leads" && ms.data().studentId) { const sr = db.doc(`students/${ms.data().studentId}`); if ((await tx.get(sr)).exists) refs.push(sr); }
        if (c.col === "students") (await tx.get(db.collection("leads").where("studentId", "==", c.id))).docs.forEach(d => refs.push(d.ref));
      }
    }
    for (const r of refs) tx.update(r, { placements: FieldValue.arrayUnion(rec), updatedAt: now });
    tx.update(ref, { stages, answers, doneAt: now, suggested: rec.suggested });
    return { pass, done: true };
  });
});

/* ---------- 网上登记: a fixed link (and QR code) where a new person fills in what they are interested in. It goes straight
   into 意向登记; someone already there with the same phone gets their entry updated instead of a second one. If they say
   they studied Chinese before, they get a placement-test link for that entry right away. ---------- */
const phoneKey = p => String(p || "").replace(/\D/g, "").slice(-9);
const clip = (v, n) => String(v ?? "").replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, n);
exports.leadSignup = onCall(examOpts, async req => {
  const d = req.data || {};
  if (d.hp) return { ok: true }; // filled by bots only (the field is hidden)
  const f = {
    who: d.who === "家长" ? "家长" : "学生", name: clip(d.name, 80), childName: clip(d.childName, 80), childAge: clip(d.childAge, 10),
    phone: clip(d.phone, 30), email: clip(d.email, 120), want: clip(d.want, 160), mode: ["线下", "线上", "都可以"].includes(d.mode) ? d.mode : "",
    when: clip(d.when, 160), source: clip(d.source, 80),
  };
  if (f.who !== "家长") { f.childName = ""; f.childAge = ""; }
  const msg = clip(d.note, 800), before = d.before === "yes";
  if (f.name.length < 2) fail("invalid-argument", "Escribe tu nombre / 请写名字");
  if (phoneKey(f.phone).length < 7) fail("invalid-argument", "Escribe un número de teléfono válido / 请写正确的电话");
  const now = new Date().toISOString(), day = ecDay();
  const line = [`Registro en línea ${day}`, before ? "ya estudió chino" : "nunca estudió chino", msg].filter(Boolean).join(" · ");
  const all = await db.collection("leads").select("phone").get(), same = all.docs.find(x => phoneKey(x.data().phone) === phoneKey(f.phone));
  let id;
  if (same) {
    // the same person registering again: fill in what was empty, add the new wish to the note, and bring them back to the top
    id = same.id;
    await db.runTransaction(async tx => {
      const cur = (await tx.get(same.ref)).data(), up = { updatedAt: now, selfReg: day, note: [cur.note, line].filter(Boolean).join("\n") };
      for (const [k, v] of Object.entries(f)) if (v && !cur[k]) up[k] = v;
      if (f.want && cur.want && cur.want !== f.want) up.note += `\nQuiere: ${f.want}`;
      if (cur.status === "不感兴趣") up.status = "跟进中";
      tx.update(same.ref, up);
    });
  } else {
    const ref = db.collection("leads").doc();
    id = ref.id;
    await ref.set({ ...f, relation: "", status: "新登记", nextDate: "", note: line, createdAt: now, createdBy: "online", updatedAt: now, selfReg: day });
  }
  if (!before) return { ok: true };
  // a placement test link for this entry (an unused one is given again)
  const old = await db.collection("placecodes").where("col", "==", "leads").where("id", "==", id).get();
  const keep = old.docs.find(x => !x.data().doneAt && (x.data().exp || "") > now);
  if (keep) return { ok: true, place: keep.id };
  for (let i = 0; i < 20; i++) {
    const c = String(100000 + crypto.randomInt(900000)), ref = db.doc(`placecodes/${c}`);
    try { await ref.create({ col: "leads", id, name: f.who === "家长" && f.childName ? f.childName : f.name, createdAt: now, by: "online", exp: new Date(Date.now() + 30 * 864e5).toISOString() }); return { ok: true, place: c }; } catch (e) { if (e.code !== 6) throw e; }
  }
  return { ok: true };
});

/* ---------- 模拟考试 by link: the office sends one student one paper (mock.html?c=code). The first device that opens
   it keeps it (the same phone can come back until it is handed in); any other device is refused, and once handed in the
   link is used up. Papers and answers stay here; the page gets them only after handing in, to show the corrections.
   The score goes to the student (and their lead, so both stay the same). ---------- */
let _mp = null;
const mockPaper = id => { _mp = _mp || require("./mockpapers.json"); return _mp.find(p => p.id === id); };
const MOCK_GRACE = 60 * 1000;
async function mockCode(code, dev) {
  if (!okCode(code)) fail("not-found", "Enlace incorrecto / 链接不对");
  if (!okDev(dev)) fail("invalid-argument", "dev");
  const ref = db.doc(`mockcodes/${code}`), s = await ref.get(); if (!s.exists) fail("not-found", "Este enlace no existe / 这个链接不存在");
  const c = s.data(), paper = mockPaper(c.paper); if (!paper) fail("not-found", "Este examen ya no existe / 这套卷子已经没有了");
  return { ref, c, paper };
}
const mockMeta = (p, c) => ({ id: p.id, group: p.group, name: p.name, desc: p.desc || "", minutes: p.minutes, n: p.n, who: c.name || "" });
const usedMsg = c => ({ done: true, who: c.name || "", score: c.score ?? null, max: c.max ?? 100, title: c.title || "" });
async function mockHand(ref, c, paper, ans, plays, reason) {
  const g = EC.grade(paper, c.seed, ans || c.ans || {}), now = new Date().toISOString(), score = Math.round(g.autoTot * 10) / 10;
  const parts = []; paper.secs.forEach((s, si) => { const nm = s.part || "全卷"; let x = parts.find(q => q.name === nm); if (!x) parts.push(x = { name: nm, got: 0, max: 0 }); x.got += g.auto[si] || 0; x.max += Number(s.pts) || 0; });
  parts.forEach(x => { x.got = Math.round(x.got * 10) / 10; x.max = Math.round(x.max * 10) / 10; });
  const rec = { code: ref.id, paper: paper.id, title: paper.title, date: ecDay(), doneAt: now, score, max: g.max, parts, reason };
  await db.runTransaction(async tx => {
    const cur = (await tx.get(ref)).data(); if (cur.status === "done") return;
    const refs = [];
    if (["leads", "students"].includes(c.col) && c.id) {
      const me = db.doc(`${c.col}/${c.id}`), ms = await tx.get(me);
      if (ms.exists) {
        refs.push(me);
        if (c.col === "leads" && ms.data().studentId) { const sr = db.doc(`students/${ms.data().studentId}`); if ((await tx.get(sr)).exists) refs.push(sr); }
        if (c.col === "students") (await tx.get(db.collection("leads").where("studentId", "==", c.id))).docs.forEach(d => refs.push(d.ref));
      }
    }
    for (const r of refs) tx.update(r, { mocks: FieldValue.arrayUnion(rec), updatedAt: now });
    tx.update(ref, { status: "done", ans: ans || cur.ans || {}, plays: plays || cur.plays || {}, doneAt: now, reason, score, max: g.max, parts, title: paper.title });
  });
  return { score, max: g.max };
}
exports.mockOpen = onCall(examOpts, async req => {
  const { code, dev } = req.data || {};
  const { ref, c, paper } = await mockCode(code, dev), now = Date.now();
  if (c.status === "done") return usedMsg(c);
  if (c.dev && c.dev !== dev) fail("permission-denied", "Este enlace ya se abrió en otro dispositivo y no se puede volver a usar. Pide uno nuevo a la academia. / 这个链接已经在另一台设备上打开过，不能再用了，请向学校要新的链接。");
  if (!c.dev) {
    if ((c.exp || "") < new Date(now).toISOString()) fail("failed-precondition", "Este enlace ya venció. Pide uno nuevo a la academia. / 链接已过期，请向学校要一个新的。");
    let took = true;
    await db.runTransaction(async tx => { const s = (await tx.get(ref)).data(); if (s.dev && s.dev !== dev) { took = false; return; } if (!s.dev) tx.update(ref, { dev, seed: crypto.randomBytes(8).toString("hex"), openedAt: new Date(now).toISOString(), status: "opened", ans: {}, plays: {}, cur: 0 }); });
    if (!took) fail("permission-denied", "Este enlace ya se abrió en otro dispositivo. / 这个链接已经在另一台设备上打开过。");
    Object.assign(c, (await ref.get()).data());
  }
  // time is up while away: hand in what was saved
  if (c.deadline && now > Date.parse(c.deadline) + MOCK_GRACE) { const r = await mockHand(ref, c, paper, c.ans, c.plays, "time"); return { ...usedMsg({ ...c, ...r }), timeUp: true }; }
  return { meta: mockMeta(paper, c), exam: EC.forStudent(paper, c.seed), started: !!c.deadline, deadline: c.deadline ? Date.parse(c.deadline) : 0, ans: c.ans || {}, plays: c.plays || {}, cur: c.cur || 0, now };
});
// the clock starts when the student presses 开始
exports.mockStart = onCall(examOpts, async req => {
  const { code, dev } = req.data || {};
  const { ref, c, paper } = await mockCode(code, dev);
  if (c.status === "done") return usedMsg(c);
  if (c.dev !== dev) fail("permission-denied", "Otro dispositivo / 另一台设备");
  let dl = c.deadline;
  if (!dl) { dl = new Date(Date.now() + paper.minutes * 60000).toISOString(); await ref.update({ deadline: dl, status: "doing" }); }
  return { deadline: Date.parse(dl), now: Date.now() };
});
exports.mockSave = onCall(examOpts, async req => {
  const { code, dev, ans, plays, cur } = req.data || {};
  const { ref, c } = await mockCode(code, dev);
  if (c.status === "done") return { done: true };
  if (c.dev !== dev) fail("permission-denied", "Otro dispositivo / 另一台设备");
  const up = {};
  if (ans && typeof ans === "object" && JSON.stringify(ans).length < 200000 && (!c.deadline || Date.now() <= Date.parse(c.deadline) + MOCK_GRACE)) up.ans = ans;
  if (plays && typeof plays === "object" && JSON.stringify(plays).length < 4000) up.plays = plays;
  if (Number.isInteger(cur)) up.cur = cur;
  if (Object.keys(up).length) await ref.update(up);
  return { ok: true };
});
// handing in: marked here; the page then gets the paper with the answers and explanations to show the corrections
exports.mockSubmit = onCall(examOpts, async req => {
  const { code, dev, ans, plays, reason } = req.data || {};
  const { ref, c, paper } = await mockCode(code, dev);
  if (c.dev !== dev) fail("permission-denied", "Otro dispositivo / 另一台设备");
  if (c.status !== "done") {
    const late = c.deadline && Date.now() > Date.parse(c.deadline) + MOCK_GRACE;
    const use = !late && ans && typeof ans === "object" && JSON.stringify(ans).length < 200000 ? ans : c.ans;
    await mockHand(ref, c, paper, use, plays, reason === "time" || late ? "time" : "student");
  }
  const d = (await ref.get()).data();
  return { paper, seed: d.seed, ans: d.ans || {}, score: d.score, max: d.max, reason: d.reason };
});
// the papers with their answers, for the office: the list to send and the exam editor
exports.mockPapers = onCall(opts, async req => {
  const t = req.auth?.token; if (!t || !ROLES.includes(t.role) || t.active !== true) fail("permission-denied", "login");
  _mp = _mp || require("./mockpapers.json"); return _mp;
});
