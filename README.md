# 思源中文学校管理系统 · Firebase 版

- `src/siyuan.html`: the app page (same file as the claude.ai artifact).
- `web/fb.js`: connects the page to Firebase (sign-in, Firestore, Storage, account functions).
- `web/config.js`: this project's public Firebase settings.
- `firestore.rules`, `storage.rules`: who may read and write what.
- `functions/`: account management (first owner, create/change/delete accounts).

Deploy: `npx firebase-tools deploy --project siyuan-academia` (the hosting page is built by `node build.js`).

Storage CORS: the app reads photos and receipts back into PDFs and backups with fetch(), which needs the bucket to allow the site's origin. Apply once with `gsutil cors set storage-cors.json gs://siyuan-academia.firebasestorage.app`.

模拟考试 (`/mock.html`): built-in CSCA and HSK 3.0 practice papers in `mock/` (original questions written in the official formats). Students open the page without a code; papers are marked in the browser and listening is read aloud by the device. `node build.js` checks every paper (right answers must give 100) and also writes `public/vendor/mock-papers.js`, which the 线上考试 editor loads so a teacher can start a real exam from a mock paper. To add a paper, write a file like `mock/hsk1-1.js` and list it in `FILES` in `mock/lib.js`.
