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
