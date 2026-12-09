export const MAX_FILE_BYTES = 100 * 1024 * 1024

/** Page tools render every page as a thumbnail, so they cap out lower than compression. */
export const MAX_PAGE_TOOL_PAGES = 200

/** Longest edge of a rendered thumbnail, in device pixels. */
export const THUMB_WIDTH = 300

export type Mode = "balanced" | "small" | "quality"

export type ModeInfo = {
	id: Mode
	name: string
	tag: string
	description: string
}

export const MODES: ModeInfo[] = [
	{
		id: "balanced",
		name: "Balanced",
		tag: "Recommended",
		description:
			"Cleans up the file and recompresses images at up to 200 dpi — sharp on screen and in print. Text, links, metadata and accessibility tags stay intact.",
	},
	{
		id: "small",
		name: "Small",
		tag: "Smallest file",
		description:
			"Downsamples large images and compresses them harder. Best for scans, email attachments and upload limits.",
	},
	{
		id: "quality",
		name: "Quality",
		tag: "Lossless",
		description:
			"Lossless clean-up only: duplicate objects, unused data and uncompressed streams. Nothing visual changes.",
	},
]

export type ProgressReporter = (progress: number, stage: string) => void

export type IntegrityChecks = {
	text: boolean
	links: boolean
	tags: boolean
	metadata: boolean
}

export type CompressResult = {
	bytes: Uint8Array
	originalSize: number
	outputSize: number
	savedPercent: number
	imagesRecompressed: number
	keptOriginal: boolean
	pageCount: number
	warnings: string[]
	checks: IntegrityChecks
}

export type WorkerResult = Omit<CompressResult, "bytes"> & { bytes: ArrayBuffer }

/* ----------------------------- page tools ----------------------------- */

export type ThumbnailPage = { page: number; rotate: number }

export type Thumbnail = {
	page: number
	rotate: number
	width: number
	height: number
	png: ArrayBuffer
}

export type PageSource = { name: string; bytes: ArrayBuffer }

export type PagePlanItem = { source: number; page: number; rotate: number }

export type PageOutput = { name: string; items: number[] }

export type OutputFile = { name: string; bytes: ArrayBuffer }

/* ----------------------------- metadata ------------------------------- */

export type InspectionField = { key: string; label: string; value: string }

export type PdfInspection = {
	pageCount: number
	version: string
	size: number
	fields: InspectionField[]
	xmp: boolean
	javascript: boolean
	signatures: boolean
	attachments: string[]
	language: string | null
}

export type CleanOptions = { attachments: boolean }

export type CleanReport = {
	originalSize: number
	outputSize: number
	removed: string[]
	xmpRemoved: boolean
	attachmentsRemoved: string[]
	pageCount: number
	textKept: boolean
	warnings: string[]
}

export type CleanResult = CleanReport & { bytes: ArrayBuffer }

/* ------------------------------- worker ------------------------------- */

export type WorkerRequest =
	| { type: "compress"; file: ArrayBuffer; mode: Mode }
	| { type: "thumbs"; bytes: ArrayBuffer; pages: ThumbnailPage[] | "all" }
	| { type: "pages"; sources: PageSource[]; plan: PagePlanItem[]; outputs: PageOutput[] }
	| { type: "inspect"; bytes: ArrayBuffer }
	| { type: "clean"; bytes: ArrayBuffer; options: CleanOptions }

export type WorkerEnvelope = WorkerRequest & { id: number }

export type WorkerResponse =
	| { type: "ready" }
	| ({ id: number } & (
			| { type: "progress"; progress: number; stage: string }
			| { type: "compressed"; result: WorkerResult }
			| { type: "thumbs"; pageCount: number; thumbs: Thumbnail[] }
			| { type: "files"; files: OutputFile[]; notes: string[] }
			| { type: "inspected"; inspection: PdfInspection }
			| { type: "cleaned"; result: CleanResult }
			| { type: "error"; message: string }
	  ))
