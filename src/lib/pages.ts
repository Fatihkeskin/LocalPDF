import * as mupdf from "mupdf"
import { PdfError } from "./compress"
import { MAX_PAGE_TOOL_PAGES, THUMB_WIDTH, type OutputFile, type PageOutput, type PagePlanItem, type PageSource, type ProgressReporter, type Thumbnail, type ThumbnailPage } from "./types"

/**
 * Page-level operations (organize, merge, split) all reduce to one model: an
 * ordered plan of (source document, page, rotation) items, emitted as one or
 * more PDF files. Everything runs in the Web Worker; no bytes leave the tab.
 */

const SAVE_OPTIONS = "compress,compress-fonts,garbage=deduplicate"

function openPdf(bytes: Uint8Array): mupdf.PDFDocument {
	let doc: mupdf.Document
	try {
		doc = mupdf.Document.openDocument(bytes, "application/pdf")
	} catch {
		throw new PdfError("That file could not be opened as a PDF. It may be damaged.")
	}
	if (doc.needsPassword()) {
		doc.destroy()
		throw new PdfError("This PDF is password-protected. Unlock it first, then try again.")
	}
	const pdf = doc.asPDF()
	if (!pdf) {
		doc.destroy()
		throw new PdfError("That file is not a PDF.")
	}
	return pdf
}

function inheritableRotation(page: mupdf.PDFPage): number {
	const value = page.getObject().getInheritable("Rotate")
	return value.isNumber() ? value.asNumber() : 0
}

function normalise(degrees: number): number {
	return ((degrees % 360) + 360) % 360
}

function setRotation(pdf: mupdf.PDFDocument, index: number, delta: number): void {
	const page = pdf.loadPage(index)
	try {
		const current = inheritableRotation(page)
		page.getObject().put("Rotate", pdf.newInteger(normalise(current + delta)))
	} finally {
		page.destroy()
	}
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	return Uint8Array.from(bytes).buffer
}

function save(pdf: mupdf.PDFDocument): Uint8Array {
	return Uint8Array.from(pdf.saveToBuffer(SAVE_OPTIONS).asUint8Array())
}

/**
 * Rotating in place would depend on MuPDF's page cache picking up the new
 * /Rotate, so rotated previews are drawn from a one-page copy instead — a fresh
 * document has nothing cached to go stale.
 */
function renderOne(pdf: mupdf.PDFDocument, page: number, rotate: number): Thumbnail {
	let holder: mupdf.PDFDocument | null = null
	let source = pdf
	let index = page

	if (normalise(rotate) !== 0) {
		holder = new mupdf.PDFDocument()
		holder.graftPage(0, pdf, page)
		setRotation(holder, 0, rotate)
		source = holder
		index = 0
	}

	let rendered: mupdf.PDFPage | null = null
	let pixmap: mupdf.Pixmap | null = null
	try {
		rendered = source.loadPage(index)
		const bounds = rendered.getBounds()
		const longEdge = Math.max(bounds[2] - bounds[0], bounds[3] - bounds[1])
		const scale = longEdge > 0 ? Math.min(6, Math.max(0.02, THUMB_WIDTH / longEdge)) : 1
		pixmap = rendered.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false)
		return {
			page,
			rotate: normalise(rotate),
			width: pixmap.getWidth(),
			height: pixmap.getHeight(),
			png: toArrayBuffer(pixmap.asPNG()),
		}
	} finally {
		pixmap?.destroy()
		rendered?.destroy()
		holder?.destroy()
	}
}

export function renderThumbs(
	bytes: Uint8Array,
	pages: ThumbnailPage[] | "all",
	report: ProgressReporter,
): { pageCount: number; thumbs: Thumbnail[] } {
	const pdf = openPdf(bytes)
	try {
		const pageCount = pdf.countPages()
		if (pageCount === 0) throw new PdfError("That PDF has no pages.")

		let requested: ThumbnailPage[]
		if (pages === "all") {
			if (pageCount > MAX_PAGE_TOOL_PAGES) {
				throw new PdfError(
					`This PDF has ${pageCount} pages. The page tools preview up to ${MAX_PAGE_TOOL_PAGES} pages — use Compress for larger documents.`,
				)
			}
			requested = Array.from({ length: pageCount }, (_, index) => ({ page: index, rotate: 0 }))
		} else {
			requested = pages
		}

		const thumbs: Thumbnail[] = []
		for (let i = 0; i < requested.length; i++) {
			const entry = requested[i]
			if (!entry || entry.page < 0 || entry.page >= pageCount) continue
			report(Math.round(((i + 1) / Math.max(1, requested.length)) * 100), `Rendering page ${entry.page + 1} of ${pageCount}`)
			try {
				thumbs.push(renderOne(pdf, entry.page, entry.rotate))
			} catch {
				// A page we cannot draw must not abort the whole preview.
			}
		}

		return { pageCount, thumbs }
	} finally {
		pdf.destroy()
	}
}

function buildNotes(sources: PageSource[]): string[] {
	const notes: string[] = []
	if (sources.length > 1) {
		notes.push(
			"Pages came from separate files: text, links and images are kept, but form fields, signatures and links that pointed between files may not survive the merge.",
		)
	}
	return notes
}

export function runPagesJob(
	sources: PageSource[],
	plan: PagePlanItem[],
	outputs: PageOutput[],
	report: ProgressReporter,
): { files: OutputFile[]; notes: string[] } {
	if (sources.length === 0) throw new PdfError("There is no document to work with.")
	if (outputs.length === 0) throw new PdfError("There is nothing to save — every page was removed.")

	const documents: mupdf.PDFDocument[] = []
	try {
		report(2, "Opening your PDF")
		for (const source of sources) documents.push(openPdf(new Uint8Array(source.bytes)))

		const total = outputs.reduce((count, output) => count + output.items.length, 0)
		let done = 0
		const files: OutputFile[] = []

		for (const output of outputs) {
			if (output.items.length === 0) continue
			const target = new mupdf.PDFDocument()
			try {
				for (const planIndex of output.items) {
					const item = plan[planIndex]
					const source = item ? documents[item.source] : undefined
					if (!item || !source) throw new PdfError("A page in the plan no longer exists — reload your files and try again.")

					const at = target.countPages()
					target.graftPage(at, source, item.page)
					if (normalise(item.rotate) !== 0) setRotation(target, at, item.rotate)

					done++
					report(Math.min(98, Math.round((done / Math.max(1, total)) * 96)), `Building ${output.name}`)
				}

				if (target.countPages() === 0) throw new PdfError(`"${output.name}" would have no pages.`)

				report(98, "Saving")
				files.push({ name: output.name, bytes: toArrayBuffer(save(target)) })
			} finally {
				target.destroy()
			}
		}

		report(100, "Done")
		return { files, notes: buildNotes(sources) }
	} finally {
		for (const document of documents) document.destroy()
	}
}
