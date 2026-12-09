# LocalPDF

A small set of PDF tools that run entirely inside your browser tab. The file you drop is read from disk into memory, rewritten with MuPDF compiled to WebAssembly inside a Web Worker, and handed back as a download. Nothing is uploaded, nothing is stored, and the page never sends your document anywhere.

## Tools

- **Compress** — three modes: lossless clean-up, balanced (~200 dpi images with the text layer, links and tags kept), and small (for email attachments).
- **Organize** — drag pages into a new order, rotate them, delete the ones you don't need, then save a new PDF.
- **Merge** — combine two or more PDFs into one document, with every page from every file in a single draggable grid.
- **Split** — turn page ranges (`1-3, 5, 8-10`) into separate PDFs, one per range.
- **Clean** — read the metadata a PDF carries (author, software, timestamps, XMP, embedded files, scripts, signatures) and download a copy with the document metadata removed.

All five share one engine and one worker. There is no backend, no API endpoint and no upload step anywhere in the app.

## Features

- **No upload step.** The app is a static bundle: the only network request it makes is for its own assets.
- **Never freezes the UI.** The engine runs in a dedicated Web Worker with a progress bar and per-stage status.
- **Page previews on-device.** Thumbnails are rendered by MuPDF to PNG in the worker and shown from `blob:` URLs.
- **Safe compression fallback.** If the result would not be smaller, or verification fails, you get your original bytes back with a clear message instead of a broken file.
- **Verification.** Every compression run re-opens the output and confirms the text layer, links, tags and metadata survived.
- **Honest limits.** Merging across files keeps text, links and images, but warns that form fields, signatures and cross-file links may not survive.
- **Metadata you can see.** The Clean tool lists every document field, XMP packet, embedded file, script and signature before anything is removed, then reopens the cleaned copy to confirm the metadata is gone and the pages are intact.

## How it works

- `src/pdf.worker.ts` — the single worker entry point. Loads `mupdf` (WASM, ~10 MB, fetched on first job) and answers three kinds of request: `compress`, `thumbs` and `pages`.
- `src/lib/compress.ts` — the compressor: walks the object tree, deduplicates streams, re-encodes images through MuPDF with a pixel budget and a decode ceiling, then saves and re-opens the result to verify it.
- `src/lib/pages.ts` — the page engine. Organize, merge and split all reduce to one model: an ordered plan of `(source document, page, rotation)` items, emitted as one or more PDFs with `graftPage` and per-page `/Rotate`.
- `src/lib/worker-client.ts` — id-correlated request/response plumbing, shared by both tools.
- `src/compress-tool.ts`, `src/pages-tool.ts`, `src/main.ts` — UI for each tool; `main.ts` mounts only the tool the URL is for.
- `partials/` — the two tool panels, written once and inlined into each page at build time by a small Vite plugin.

## Pages

Each tool has its own URL so it can be indexed for its own search intent:

| URL | Tool |
|---|---|
| `/` | Hub, linking to the four tools |
| `/compress-pdf/` | Compress |
| `/merge-pdf/` | Merge |
| `/split-pdf/` | Split |
| `/organize-pdf/` | Organize pages |
| `/clean-pdf/` | Clean metadata |

`public/sitemap.xml` and `public/robots.txt` list these; each page carries its own title, description, canonical URL and `SoftwareApplication` JSON-LD.

## Development

```bash
npm install
npm run dev        # http://127.0.0.1:5173  (and /merge-pdf/, /split-pdf/, /organize-pdf/)
npm run typecheck
npm run build      # static output in dist/
```

To host it, upload `dist/` to any static host: serve `.wasm` as `application/wasm`, cache `assets/*` immutably and don't cache the HTML. The build uses an absolute `base` (`/`) because the tool pages live in subdirectories — hosting under a path prefix would need a different base.

## Known limits

- Encrypted / password-protected PDFs are rejected by every tool.
- Page tools preview up to 200 pages (they render every page as a thumbnail). Compression has no page limit.
- Images above a 70 MP decode ceiling are skipped rather than risk the tab.
- Split produces one download per range; there is no ZIP packaging.
- Merging keeps pages, text and links, but PDF form fields and digital signatures are not guaranteed to survive.
- Cleaning removes document metadata, not page content: visible text is not redacted, and rewriting a signed PDF invalidates its signature.
- The first run downloads the ~10 MB WASM engine; later runs are served from the browser cache.

## License

LocalPDF is free software under the **GNU Affero General Public License, version 3 or later** — see [LICENSE](LICENSE).

It has to be: the PDF engine is [MuPDF.js](https://github.com/ArtifexSoftware/mupdf.js), which Artifex distributes under the AGPL. Because this app ships that engine to your browser, the whole application is licensed under the same terms. If you host a modified version, AGPL §13 requires you to offer its source to the people who use it — the "Source code" link in the page footer is there for exactly that.

If you need to ship this under a non-AGPL license, commercial licensing for MuPDF is available from [Artifex](https://artifex.com/licensing/).
