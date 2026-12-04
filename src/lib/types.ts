export const MAX_FILE_BYTES = 100 * 1024 * 1024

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

export type WorkerRequest = {
	type: "compress"
	file: ArrayBuffer
	mode: Mode
}

export type WorkerResponse =
	| { type: "ready" }
	| { type: "progress"; progress: number; stage: string }
	| { type: "done"; result: WorkerResult }
	| { type: "error"; message: string }
