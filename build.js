// Builds public/index.html: the Firebase libraries, this project's settings and fb.js, then the same page that runs on claude.ai (src/siyuan.html).
const fs = require("fs"), path = require("path");
const V = "10.14.1", libs = ["app", "auth", "firestore", "storage", "functions"].map(n => `<script src="https://www.gstatic.com/firebasejs/${V}/firebase-${n}-compat.js"></script>`).join("\n");
const r = f => fs.readFileSync(path.join(__dirname, f), "utf8");
const emu = process.argv.includes("--emulator");
const page = r("src/siyuan.html");
const html = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<style>*,*::before,*::after{box-sizing:border-box}body{margin:0}</style>
${libs}
<script>${r("web/config.js")}${emu ? "\nwindow.FIREBASE_EMULATOR = true;" : ""}</script>
<script>${r("web/fb.js")}</script>
<script>${r("functions/examcore.js")}</script>
<script>${r("functions/placecore.js")}</script>
</head><body>
${page}
</body></html>
`;
fs.mkdirSync(path.join(__dirname, "public/vendor"), { recursive: true });
fs.writeFileSync(path.join(__dirname, "public/index.html"), html);
console.log("public/index.html", (html.length / 1024).toFixed(0) + " KB" + (emu ? " (emulator)" : ""));
// the exam page students open with their code (no sign-in); it shares the marking rules with the Cloud Functions
const exLibs = ["app", "auth", "firestore", "functions"].map(n => `<script src="https://www.gstatic.com/firebasejs/${V}/firebase-${n}-compat.js"></script>`).join("\n");
const examPage = (extra, mock) => `<!doctype html>
<html lang="es" translate="no"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="google" content="notranslate">
${mock ? "" : exLibs}
<script>${r("web/config.js")}${emu ? "\nwindow.FIREBASE_EMULATOR = true;" : ""}</script>
<script>${r("functions/examcore.js")}</script>
<script>${r("web/vendor/qrcode.js")}</script>
<script>${r("web/vendor/hanzi-writer.min.js")}</script>${extra}
</head><body>
${r("src/exam.html")}
</body></html>
`;
const exam = examPage("");
fs.writeFileSync(path.join(__dirname, "public/exam.html"), exam);
// the placement test a student opens from the link the office sends (nivel.html?c=code); the questions come from the Cloud Functions
const nivel = `<!doctype html>
<html lang="es" translate="no"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="google" content="notranslate">
${["app", "functions"].map(n => `<script src="https://www.gstatic.com/firebasejs/${V}/firebase-${n}-compat.js"></script>`).join("\n")}
<script>${r("web/config.js")}${emu ? "\nwindow.FIREBASE_EMULATOR = true;" : ""}</script>
</head><body>
${r("src/nivel.html")}
</body></html>
`;
fs.writeFileSync(path.join(__dirname, "public/nivel.html"), nivel);
console.log("public/nivel.html", (nivel.length / 1024).toFixed(0) + " KB");
// the fixed sign-up link behind the QR code: what a new person fills in goes straight into 意向登记
const reg = nivel.replace(r("src/nivel.html"), () => r("src/registro.html"));
fs.writeFileSync(path.join(__dirname, "public/registro.html"), reg);
console.log("public/registro.html", (reg.length / 1024).toFixed(0) + " KB");
// 模拟考试: the built-in CSCA and HSK practice papers on their own page (no code, marked in the browser),
// and as a file the exam editor loads when a teacher starts a paper from one of them
const mockJson = JSON.stringify(require("./mock/lib").papers()).replace(/</g, "\\u003c");
fs.writeFileSync(path.join(__dirname, "public/mock.html"), examPage(`\n<script>window.MOCK_PAPERS = ${mockJson};</script>`, true));
fs.writeFileSync(path.join(__dirname, "public/vendor/mock-papers.js"), `window.MOCK_PAPERS = ${mockJson};\n`);
console.log("public/mock.html", (mockJson.length / 1024).toFixed(0) + " KB of papers");
// pinyin for the exam editor, loaded only when a teacher opens it
fs.copyFileSync(path.join(__dirname, "web/vendor/pinyin-pro.js"), path.join(__dirname, "public/vendor/pinyin-pro.js"));
// the QR code maker for the 登记 link, loaded only when someone opens it
fs.copyFileSync(path.join(__dirname, "web/vendor/qrcode.js"), path.join(__dirname, "public/vendor/qrcode.js"));
console.log("public/exam.html", (exam.length / 1024).toFixed(0) + " KB");
