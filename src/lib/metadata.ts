import * as mupdf from "mupdf"
import { PdfError } from "./compress"
import type { CleanOptions, CleanReport, InspectionField, PdfInspection, ProgressReporter } from "./types"

/**
 * Document metadata is the part of a PDF nobody looks at: the /Info dictionary,
 * the XMP packet, embedded files, scripts and signatures. This module reads it
 * and can rewrite the file without it. All of it runs in the Web Worker; the
 * file never leaves the tab.
 */

const INFO_FIELDS: ReadonlyArray<{ key: string; label: string }> = [
	{ key: "info:Title", label: "Title" },
	{ key: "info:Author", label: "Author" },
	{ key: "info:Subject", label: "Subject" },
	{ key: "info:Keywords", label: "Keywords" },
	{ key: "info:Creator", label: "Creator" },
	{ key: "info:Producer", label: "Producer" },
	{ key: "info:CreationDate", label: "Created" },
	{ key: "info:ModDate", label: "Modified" },
]

/**
 * Garbage collection is what physically drops the removed strings: without it
 * the old /Info object and the XMP stream would still sit in the file as
 * unreferenced bytes.
 */
const SAVE_OPTIONS = "garbage=deduplicate,compress"

export type CleanOutcome = CleanReport & { bytes: Uint8Array }

type OpenPdf = { doc: mupdf.Document; pdf: mupdf.PDFDocument }

/**
 * MuPDF returns a shared PDFObject.Null for absent keys, and that object has no
 * document reference — calling resolve() on it throws a TypeError.
 */
function deref(obj: mupdf.PDFObject): mupdf.PDFObject | null {
	if (obj.isNull()) return null
	return obj.isIndirect() ? obj.resolve() : obj
}

function openPdf(input: Uint8Array): OpenPdf {
	let doc: mupdf.Document
	try {
		doc = mupdf.Document.openDocument(input, "application/pdf")
	} catch {
		throw new PdfError("That file could not be opened as a PDF. It may be damaged.")
	}
	if (doc.needsPassword()) {
		doc.destroy()
		throw new PdfError("This PDF is password-protected. Remove the password and try again.")
	}
	const pdf = doc.asPDF()
	if (!pdf) {
		doc.destroy()
		throw new PdfError("That file is not a PDF.")
	}
	return { doc, pdf }
}

function readField(pdf: mupdf.PDFDocument, key: string): string {
	try {
		return pdf.getMetaData(key)?.trim() ?? ""
	} catch {
		return ""
	}
}

function readFields(pdf: mupdf.PDFDocument): InspectionField[] {
	const fields: InspectionField[] = []
	for (const field of INFO_FIELDS) {
		const value = readField(pdf, field.key)
		if (value) fields.push({ key: field.key, label: field.label, value })
	}
	return fields
}

function catalog(pdf: mupdf.PDFDocument): mupdf.PDFObject | null {
	try {
		return deref(pdf.getTrailer().get("Root"))
	} catch {
		return null
	}
}

function hasXmp(root: mupdf.PDFObject | null): boolean {
	if (!root) return false
	try {
		return !root.get("Metadata").isNull()
	} catch {
		return false
	}
}

function hasJavascript(root: mupdf.PDFObject | null): boolean {
	if (!root) return false
	try {
		const names = deref(root.get("Names"))
		if (names?.isDictionary() && !names.get("JavaScript").isNull()) return true
		const open = deref(root.get("OpenAction"))
		if (open?.isDictionary()) {
			const action = deref(open.get("S"))
			if (action?.isName() && action.asName() === "JavaScript") return true
		}
		return !root.get("AA").isNull()
	} catch {
		return false
	}
}

function hasSignatures(root: mupdf.PDFObject | null): boolean {
	if (!root) return false
	try {
		const form = deref(root.get("AcroForm"))
		if (!form?.isDictionary()) return false
		const flags = deref(form.get("SigFlags"))
		return flags?.isNumber() === true && (flags.asNumber() & 1) === 1
	} catch {
		return false
	}
}

function listAttachments(pdf: mupdf.PDFDocument): string[] {
	try {
		return Object.keys(pdf.getEmbeddedFiles())
	} catch {
		return []
	}
}

function countPages(pdf: mupdf.PDFDocument): number {
	try {
		return pdf.countPages()
	} catch {
		return 0
	}
}

function versionLabel(pdf: mupdf.PDFDocument): string {
	try {
		const version = pdf.getVersion()
		return version > 0 ? `PDF ${Math.floor(version / 10)}.${version % 10}` : "PDF"
	} catch {
		return "PDF"
	}
}

function languageOf(pdf: mupdf.PDFDocument): string | null {
	try {
		return pdf.getLanguage()
	} catch {
		return null
	}
}

function firstPageText(pdf: mupdf.PDFDocument): string {
	let page: mupdf.PDFPage | null = null
	let stext: mupdf.StructuredText | null = null
	try {
		page = pdf.loadPage(0)
		stext = page.toStructuredText("preserve-whitespace")
		return stext.asText().replace(/\s+/g, " ").trim()
	} catch {
		return ""
	} finally {
		stext?.destroy()
		page?.destroy()
	}
}

export function inspectPdf(input: Uint8Array): PdfInspection {
	const { doc, pdf } = openPdf(input)
	try {
		const pages = countPages(pdf)
		if (pages === 0) throw new PdfError("That PDF has no pages to scan.")
		const root = catalog(pdf)
		return {
			pageCount: pages,
			version: versionLabel(pdf),
			size: input.length,
			fields: readFields(pdf),
			xmp: hasXmp(root),
			javascript: hasJavascript(root),
			signatures: hasSignatures(root),
			attachments: listAttachments(pdf),
			language: languageOf(pdf),
		}
	} finally {
		doc.destroy()
	}
}

type Verdict = { clean: boolean; pages: number; textKept: boolean }

function verify(output: Uint8Array, textBefore: string): Verdict {
	let doc: mupdf.Document | null = null
	try {
		doc = mupdf.Document.openDocument(output, "application/pdf")
		const pdf = doc.asPDF()
		if (!pdf) return { clean: false, pages: 0, textKept: false }
		return {
			clean: readFields(pdf).length === 0 && !hasXmp(catalog(pdf)),
			pages: countPages(pdf),
			textKept: textBefore === "" || firstPageText(pdf) === textBefore,
		}
	} catch {
		return { clean: false, pages: 0, textKept: false }
	} finally {
		doc?.destroy()
	}
}

export function cleanPdf(input: Uint8Array, options: CleanOptions, report: ProgressReporter): CleanOutcome {
	report(4, "Reading your PDF")
	const { doc, pdf } = openPdf(input)
	try {
		const pages = countPages(pdf)
		if (pages === 0) throw new PdfError("That PDF has no pages to clean.")

		const root = catalog(pdf)
		const signed = hasSignatures(root)
		const scripts = hasJavascript(root)
		const attached = listAttachments(pdf)
		const textBefore = firstPageText(pdf)

		report(28, "Clearing the document info")
		const removed: string[] = []
		for (const field of INFO_FIELDS) {
			if (!readField(pdf, field.key)) continue
			pdf.setMetaData(field.key, "")
			removed.push(field.label)
		}

		report(42, "Removing the XMP packet")
		let xmpRemoved = false
		if (root) {
			try {
				if (!root.get("Metadata").isNull()) {
					root.delete("Metadata")
					xmpRemoved = true
				}
			} catch {
				// A /Metadata entry the engine cannot address is left as it is.
			}
		}

		const attachmentsRemoved: string[] = []
		if (options.attachments) {
			for (const name of attached) {
				try {
					pdf.deleteEmbeddedFile(name)
					attachmentsRemoved.push(name)
				} catch {
					// Keep anything the engine cannot remove instead of breaking the file.
				}
			}
		}

		report(58, "Rebuilding the file")
		const output = pdf.saveToBuffer(SAVE_OPTIONS).asUint8Array().slice()

		report(82, "Checking the cleaned copy")
		const verdict = verify(output, textBefore)

		if (!verdict.clean || verdict.pages !== pages) {
			report(100, "Done")
			return {
				bytes: new Uint8Array(input),
				originalSize: input.length,
				outputSize: input.length,
				removed: [],
				xmpRemoved: false,
				attachmentsRemoved: [],
				pageCount: pages,
				textKept: true,
				warnings: [
					"The cleaned copy did not come back as expected, so your original file was kept unchanged. Nothing was uploaded.",
				],
			}
		}

		const warnings: string[] = []
		if (signed) {
			warnings.push(
				"This PDF was digitally signed. Rewriting it invalidates the signature — the cleaned copy is a new, unsigned document.",
			)
		}
		if (scripts) {
			warnings.push(
				"This PDF contains JavaScript. A script is document content rather than metadata, so it was left in place.",
			)
		}
		if (attached.length > 0 && !options.attachments) {
			const kept = attached.length === 1 ? "1 embedded file is" : `${attached.length} embedded files are`
			warnings.push(`${kept} still inside the copy. Run the clean step again with the embedded-file option to remove them.`)
		}
		if (!verdict.textKept) {
			warnings.push("The first page's text changed while the file was rewritten. Check the cleaned copy before you send it.")
		}
		if (removed.length === 0 && !xmpRemoved) {
			warnings.push("There was no document metadata to remove; the copy is a straight rewrite of the same file.")
		}
		if (output.length > input.length) {
			warnings.push(
				`The cleaned copy is ${output.length - input.length} bytes larger because the whole file was rewritten. Its metadata is gone.`,
			)
		}

		report(100, "Done")
		return {
			bytes: output,
			originalSize: input.length,
			outputSize: output.length,
			removed,
			xmpRemoved,
			attachmentsRemoved,
			pageCount: verdict.pages,
			textKept: verdict.textKept,
			warnings,
		}
	} finally {
		doc.destroy()
	}
}
