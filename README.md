# 思源中文学校管理系统 · Firebase 版

- `src/siyuan.html`: the app page (same file as the claude.ai artifact).
- `web/fb.js`: connects the page to Firebase (sign-in, Firestore, Storage, account functions).
- `web/config.js`: this project's public Firebase settings.
- `firestore.rules`, `storage.rules`: who may read and write what.
- `functions/`: account management (first owner, create/change/delete accounts).

Deploy: `npx firebase-tools deploy --project siyuan-academia` (the hosting page is built by `node build.js`).

Storage CORS: the app reads photos and receipts back into PDFs and backups with fetch(), which needs the bucket to allow the site's origin. Apply once with `gsutil cors set storage-cors.json gs://siyuan-academia.firebasestorage.app`.

模拟考试 (`/mock.html?c=code`): built-in CSCA and HSK 3.0 practice papers in `mock/` (original questions written in the official formats). The office sends one student one paper as a link that works once (the first device that opens it keeps it until handed in). `node build.js` checks every paper (right answers must give 100) and writes `functions/mockpapers.json` (commit it): the Cloud Functions `mockOpen` / `mockStart` / `mockSave` / `mockSubmit` mark the papers there, and `mockPapers` gives signed-in staff the papers for the exam editor. To add a paper, write a file like `mock/hsk1-1.js` and list it in `FILES` in `mock/lib.js`.
