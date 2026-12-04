import * as mupdf from "mupdf"
import type { CompressResult, IntegrityChecks, Mode, ProgressReporter } from "./types"

/**
 * Everything here runs inside the Web Worker. No network access, no storage:
 * the file is read from memory, rewritten by MuPDF (compiled to WebAssembly)
 * and handed back as bytes.
 */

type ImageSettings = {
	/** Hard cap on the long edge, in pixels. */
	maxDimension: number
	/** Cap on effective resolution, measured against the page's long edge. */
	maxDpi: number
	/** Cap on the replacement image itself, so huge pages cannot blow the heap. */
	maxOutputPixels: number
	quality: number
	minDimension: number
	/** Only keep the new image if it saves at least this share of the old bytes. */
	minSaving: number
	allowColorConversion: boolean
	label: string
}

type ImageOutcome = "replaced" | "skipped" | "tooLarge"

const IMAGE_SETTINGS: Record<Exclude<Mode, "quality">, ImageSettings> = {
	balanced: {
		maxDimension: Number.POSITIVE_INFINITY,
		maxDpi: 200,
		maxOutputPixels: 12_000_000,
		quality: 80,
		minDimension: 200,
		minSaving: 0.85,
		allowColorConversion: false,
		label: "up to 200 dpi, JPEG quality 80",
	},
	small: {
		maxDimension: 1400,
		maxDpi: 150,
		maxOutputPixels: 4_000_000,
		quality: 55,
		minDimension: 120,
		minSaving: 0.9,
		allowColorConversion: true,
		label: "at most 1400 px, JPEG quality 55",
	},
}

/** One decoded pixmap has to fit in the WASM heap (~3 bytes per pixel). */
const MAX_IMAGE_PIXELS = 70_000_000

const SAVE_OPTIONS = "compress,compress-images,compress-fonts,garbage=deduplicate"
const TEXT_SAMPLES = 3

export class PdfError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "PdfError"
	}
}

type Snapshot = {
	pages: number
	tagged: boolean
	title: string
	text: { page: number; content: string }[]
	annots: number
	images: number
}

function countEntries(obj: mupdf.PDFObject): number {
	let count = 0
	obj.forEach(() => {
		count++
	})
	return count
}

/**
 * MuPDF returns a shared PDFObject.Null for absent keys, and that object has no
 * document reference — calling resolve() on it throws a TypeError. Optional
 * lookups (Annots, StructTreeRoot, XObject, …) all go through here.
 */
function deref(obj: mupdf.PDFObject): mupdf.PDFObject | null {
	if (obj.isNull()) return null
	return obj.isIndirect() ? obj.resolve() : obj
}

function textOf(page: mupdf.PDFPage): string {
	let stext: mupdf.StructuredText | null = null
	try {
		stext = page.toStructuredText("preserve-whitespace")
		return stext.asText().replace(/\s+/g, " ").trim()
	} catch {
		return ""
	} finally {
		stext?.destroy()
	}
}

function snapshot(pdf: mupdf.PDFDocument): Snapshot {
	const pages = pdf.countPages()
	const indexes = [...new Set([0, Math.floor(pages / 2), pages - 1])]
		.filter((i) => i >= 0 && i < pages)
		.slice(0, TEXT_SAMPLES)

	const text: Snapshot["text"] = []
	let annots = 0
	let images = 0

	for (let i = 0; i < pages; i++) {
		let page: mupdf.PDFPage | null = null
		try {
			page = pdf.loadPage(i)
			if (indexes.includes(i)) {
				text.push({ page: i, content: textOf(page) })
			}
			const pageObj = page.getObject()

			const annotsObj = deref(pageObj.get("Annots"))
			if (annotsObj?.isArray()) annots += countEntries(annotsObj)

			// Resources are inheritable, and a page without its own entry is normal.
			const resources = deref(pageObj.getInheritable("Resources"))
			if (resources?.isDictionary()) {
				const xobjects = deref(resources.get("XObject"))
				if (xobjects?.isDictionary()) {
					xobjects.forEach((value) => {
						if (value.isStream() && value.get("Subtype").asName() === "Image") images++
					})
				}
			}
		} catch {
			// A page we cannot parse should not abort the whole job.
		} finally {
			page?.destroy()
		}
	}

	const root = deref(pdf.getTrailer().get("Root"))
	const structRoot = root ? deref(root.get("StructTreeRoot")) : null
	let title = ""
	try {
		title = pdf.getMetaData("info:Title")?.trim() ?? ""
	} catch {
		title = ""
	}

	return {
		pages,
		tagged: structRoot?.isDictionary() === true,
		title,
		text,
		annots,
		images,
	}
}

/**
 * Replace photographic image XObjects with smaller JPEGs. Conservative by
 * design: masks, transparency, tiny images, bilevel images and oversized
 * rasters are left untouched, and the replacement is only kept when it
 * actually saves bytes.
 */
function recompressImages(
	pdf: mupdf.PDFDocument,
	mode: Exclude<Mode, "quality">,
	report: ProgressReporter,
): { recompressed: number; skippedLarge: number } {
	const settings = IMAGE_SETTINGS[mode]
	const pages = pdf.countPages()
	const attempted = new Set<number>()
	let recompressed = 0
	let skippedLarge = 0
	let lastProgress = -1

	for (let i = 0; i < pages; i++) {
		const progress = 16 + Math.round((i / Math.max(1, pages)) * 64)
		if (progress !== lastProgress && (i % 2 === 0 || i === pages - 1)) {
			lastProgress = progress
			report(progress, `Recompressing images — page ${i + 1} of ${pages}`)
		}

		let page: mupdf.PDFPage | null = null
		try {
			page = pdf.loadPage(i)
			const bounds = page.getBounds()
			const pageInches = Math.max(bounds[2] - bounds[0], bounds[3] - bounds[1]) / 72
			// Nothing on this page can need more pixels than its long edge at maxDpi.
			const dimensionCap = Math.min(
				settings.maxDimension,
				Math.max(1, Math.ceil(pageInches * settings.maxDpi)),
			)
			const resources = deref(page.getObject().getInheritable("Resources"))
			if (!resources?.isDictionary()) continue
			const xobjects = deref(resources.get("XObject"))
			if (!xobjects?.isDictionary()) continue

			const entries: Array<[string, mupdf.PDFObject]> = []
			xobjects.forEach((value, key) => {
				if (typeof key === "string") entries.push([key, value])
			})

			for (const [, ref] of entries) {
				try {
					const outcome = replaceImage(pdf, ref, settings, dimensionCap, attempted)
					if (outcome === "replaced") recompressed++
					else if (outcome === "tooLarge") skippedLarge++
				} catch {
					// One unusual image must not break the document.
				}
			}
		} catch {
			// Skip unreadable pages.
		} finally {
			page?.destroy()
		}
	}

	return { recompressed, skippedLarge }
}

function replaceImage(
	pdf: mupdf.PDFDocument,
	ref: mupdf.PDFObject,
	settings: ImageSettings,
	dimensionCap: number,
	attempted: Set<number>,
): ImageOutcome {
	if (!ref.isIndirect() || !ref.isStream()) return "skipped"
	const objectNumber = ref.asIndirect()
	if (attempted.has(objectNumber)) return "skipped"
	attempted.add(objectNumber)

	const subtype = deref(ref.get("Subtype"))
	if (subtype?.asName() !== "Image") return "skipped"
	const imageMask = ref.get("ImageMask")
	if (imageMask.isBoolean() && imageMask.asBoolean()) return "skipped"
	if (!ref.get("SMask").isNull()) return "skipped"
	if (!ref.get("Mask").isNull()) return "skipped"

	const bits = ref.get("BitsPerComponent")
	if (bits.isNumber() && bits.asNumber() <= 2) return "skipped"

	const width = ref.get("Width").asNumber()
	const height = ref.get("Height").asNumber()
	if (!Number.isFinite(width) || !Number.isFinite(height)) return "skipped"
	if (width < settings.minDimension || height < settings.minDimension) return "skipped"
	if (width * height > MAX_IMAGE_PIXELS) return "tooLarge"

	let originalLength = 0
	try {
		originalLength = ref.readRawStream().length
	} catch {
		return "skipped"
	}
	if (originalLength < 24 * 1024) return "skipped"

	let image: mupdf.Image | null = null
	let source: mupdf.Pixmap | null = null
	let converted: mupdf.Pixmap | null = null
	let scaled: mupdf.Pixmap | null = null
	try {
		image = pdf.loadImage(ref)
		if (image.getImageMask()) return "skipped"
		source = image.toPixmap()

		const sourceSpace = source.getColorSpace()
		const isGray = sourceSpace?.isGray() ?? false
		if (!isGray && !(sourceSpace?.isRGB() ?? false) && !settings.allowColorConversion) return "skipped"

		const targetSpace = isGray ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB
		// Gray and RGB stay as they are; CMYK/Lab/ICC images are converted for Small.
		const needsConversion = !isGray && !(sourceSpace?.isRGB() ?? false)
		converted = needsConversion ? source.convertToColorSpace(targetSpace) : null
		const base = converted ?? source

		const pixelWidth = base.getWidth()
		const pixelHeight = base.getHeight()
		if (!pixelWidth || !pixelHeight) return "skipped"

		const ratio = Math.min(
			1,
			dimensionCap / Math.max(pixelWidth, pixelHeight),
			Math.sqrt(settings.maxOutputPixels / (pixelWidth * pixelHeight)),
		)
		const targetWidth = Math.max(1, Math.round(pixelWidth * ratio))
		const targetHeight = Math.max(1, Math.round(pixelHeight * ratio))

		if (ratio < 1) {
			scaled = base.warp(
				[
					[0, 0],
					[pixelWidth, 0],
					[0, pixelHeight],
					[pixelWidth, pixelHeight],
				],
				targetWidth,
				targetHeight,
			)
		}

		const output = (scaled ?? base).asJPEG(settings.quality)
		if (output.length >= originalLength * settings.minSaving) return "skipped"

		ref.writeRawStream(output)
		ref.put("Width", targetWidth)
		ref.put("Height", targetHeight)
		ref.put("ColorSpace", pdf.newName(isGray ? "DeviceGray" : "DeviceRGB"))
		ref.put("BitsPerComponent", 8)
		ref.put("Filter", pdf.newName("DCTDecode"))
		ref.delete("Decode")
		ref.delete("DecodeParms")

		return "replaced"
	} catch {
		return "skipped"
	} finally {
		scaled?.destroy()
		converted?.destroy()
		source?.destroy()
		image?.destroy()
	}
}

function sameText(before: Snapshot, after: Snapshot): boolean {
	if (before.text.length !== after.text.length) return false
	return before.text.every((sample, i) => sample.content === after.text[i]?.content)
}

function buildWarnings(
	mode: Mode,
	before: Snapshot,
	after: Snapshot,
	imagesRecompressed: number,
	checks: IntegrityChecks,
): string[] {
	const warnings: string[] = []

	if (imagesRecompressed > 0) {
		const settings = IMAGE_SETTINGS[mode as Exclude<Mode, "quality">]
		const images = imagesRecompressed === 1 ? "1 image was" : `${imagesRecompressed} images were`
		warnings.push(
			`${images} recompressed (${settings.label}) — images may look slightly softer. Text, links and tags were left alone.`,
		)
	}
	if (!checks.text) warnings.push("The text layer changed, so this mode is not a faithful copy.")
	if (!checks.links) warnings.push("Links or annotations were dropped.")
	if (!checks.tags) warnings.push("Accessibility tags (structure tree) were dropped.")
	if (!checks.metadata) warnings.push("Document metadata such as the title was dropped.")
	if (after.images < before.images) {
		warnings.push(`${before.images - after.images} embedded image(s) were removed.`)
	}

	return warnings
}

export function compressPdf(input: Uint8Array, mode: Mode, report: ProgressReporter): CompressResult {
	report(3, "Reading your PDF")
	let doc: mupdf.Document
	try {
		doc = mupdf.Document.openDocument(input, "application/pdf")
	} catch {
		throw new PdfError("That file could not be opened as a PDF. It may be damaged.")
	}

	let pageCount = 0
	try {
		if (doc.needsPassword()) {
			throw new PdfError("This PDF is password-protected. Remove the password and try again.")
		}
		const pdf = doc.asPDF()
		if (!pdf) throw new PdfError("That file is not a PDF.")
		try {
			pageCount = doc.countPages()
		} catch {
			pageCount = 0
		}
		if (pageCount === 0) throw new PdfError("That PDF has no pages to compress.")

		report(9, "Checking text, links and tags")
		const before = snapshot(pdf)

		let imagesRecompressed = 0
		let skippedLarge = 0
		if (mode !== "quality") {
			const pass = recompressImages(pdf, mode, report)
			imagesRecompressed = pass.recompressed
			skippedLarge = pass.skippedLarge
		}

		report(84, "Rebuilding the file")
		const output = pdf.saveToBuffer(SAVE_OPTIONS).asUint8Array().slice()

		report(92, "Verifying the result")
		let after: Snapshot | null = null
		try {
			const verifyDoc = mupdf.Document.openDocument(output, "application/pdf")
			const verifyPdf = verifyDoc.asPDF()
			after = verifyPdf ? snapshot(verifyPdf) : null
			verifyDoc.destroy()
		} catch {
			after = null
		}

		const originalSize = input.length
		const keptOriginal = new Uint8Array(input)

		if (!after) {
			return {
				bytes: keptOriginal,
				originalSize,
				outputSize: originalSize,
				savedPercent: 0,
				imagesRecompressed: 0,
				keptOriginal: true,
				pageCount,
				warnings: ["We could not verify the compressed file, so your original PDF was kept unchanged."],
				checks: { text: true, links: true, tags: true, metadata: true },
			}
		}

		const checks: IntegrityChecks = {
			text: sameText(before, after),
			links: after.annots >= before.annots,
			tags: after.tagged === before.tagged,
			metadata: !before.title || after.title === before.title,
		}
		const structuralLoss = !checks.text || !checks.links || !checks.tags || after.pages !== before.pages

		if (structuralLoss || output.length >= originalSize) {
			const warnings: string[] = []
			if (structuralLoss) {
				warnings.push(
					"Compression would have changed the document structure (text, links, tags or pages), so your original file was kept unchanged.",
				)
			} else if (skippedLarge > 0) {
				warnings.push(
					`${skippedLarge === 1 ? "One image is" : `${skippedLarge} images are`} too large for this mode to recompress safely, so your original file was kept. The Small mode downsamples such images.`,
				)
			} else {
				warnings.push("This PDF is already optimised — the compressed version was no smaller, so your original file was kept.")
			}
			report(100, "Done")
			return {
				bytes: keptOriginal,
				originalSize,
				outputSize: originalSize,
				savedPercent: 0,
				imagesRecompressed: 0,
				keptOriginal: true,
				pageCount,
				warnings,
				checks: { text: true, links: true, tags: true, metadata: true },
			}
		}

		report(100, "Done")
		return {
			bytes: output,
			originalSize,
			outputSize: output.length,
			savedPercent: Math.max(0, (1 - output.length / originalSize) * 100),
			imagesRecompressed,
			keptOriginal: false,
			pageCount,
			warnings: buildWarnings(mode, before, after, imagesRecompressed, checks),
			checks,
		}
	} catch (error) {
		// Never lose the user's file over an engine problem: hand back the original.
		if (error instanceof PdfError) throw error
		console.error("LocalPDF could not rewrite this PDF:", error)
		report(100, "Done")
		return {
			bytes: new Uint8Array(input),
			originalSize: input.length,
			outputSize: input.length,
			savedPercent: 0,
			imagesRecompressed: 0,
			keptOriginal: true,
			pageCount,
			warnings: [
				"This PDF has content LocalPDF could not rewrite safely, so your original file was kept unchanged.",
			],
			checks: { text: true, links: true, tags: true, metadata: true },
		}
	} finally {
		doc.destroy()
	}
}
