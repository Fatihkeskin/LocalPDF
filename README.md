# LocalPDF

A PDF compressor that runs entirely inside your browser tab. The file you drop is read from disk into memory, compressed with MuPDF compiled to WebAssembly inside a Web Worker, and handed back as a download. Nothing is uploaded, nothing is stored, and the page never sends your document anywhere.

## Features

- **No upload step.** There is no backend and no API endpoint — the app is a static bundle.
- **Three compression modes:**
  - **Quality** — lossless: drops redundant objects and unused resources, leaves images untouched.
  - **Balanced** — images resampled to ~200 dpi with a 12 MP output budget, while the text layer, links and accessibility tags are kept.
  - **Small** — ~150 dpi and a 1400 px longest edge, 4 MP budget. For email attachments and quick previews.
- **Never freezes the UI.** The engine runs in a dedicated Web Worker with a progress bar and per-stage status.
- **Safe fallback.** If the result would not be smaller, or verification fails, you get your original bytes back with a clear message instead of a broken file.
- **Verification.** Every run re-opens the output and confirms the text layer, links, tags and metadata survived.

## How it works

`src/compress.worker.ts` loads `mupdf` (WASM, ~10 MB, fetched only when you start a job) inside the worker. `src/lib/compress.ts` walks the object tree, deduplicates streams, re-encodes images through MuPDF with a pixel budget and a decode ceiling, then saves and re-opens the result to verify it. Mode definitions live in `src/lib/types.ts`.

## Development

```bash
npm install
npm run dev        # http://127.0.0.1:5173
npm run typecheck
npm run build      # static output in dist/
```

To host it, upload `dist/` to any static host: serve `.wasm` as `application/wasm`, cache `assets/*` immutably and don't cache `index.html`.

## Known limits

- Encrypted / password-protected PDFs are rejected.
- Images above a 70 MP decode ceiling are skipped rather than risk the tab.
- The first run downloads the ~10 MB WASM engine; later runs are served from the browser cache.

## License

LocalPDF is free software under the **GNU Affero General Public License, version 3 or later** — see [LICENSE](LICENSE).

It has to be: the compression engine is [MuPDF.js](https://github.com/ArtifexSoftware/mupdf.js), which Artifex distributes under the AGPL. Because this app ships that engine to your browser, the whole application is licensed under the same terms. If you host a modified version, AGPL §13 requires you to offer its source to the people who use it — the "Source code" link in the page footer is there for exactly that.

If you need to ship this under a non-AGPL license, commercial licensing for MuPDF is available from [Artifex](https://artifex.com/licensing/).
