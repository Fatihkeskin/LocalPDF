import {
	type CleanOptions,
	type CleanResult,
	type Mode,
	type OutputFile,
	type PageOutput,
	type PagePlanItem,
	type PageSource,
	type PdfInspection,
	type ProgressReporter,
	type Thumbnail,
	type ThumbnailPage,
	type WorkerEnvelope,
	type WorkerRequest,
	type WorkerResponse,
	type WorkerResult,
} from "./types"

/**
 * One worker, many jobs. Every request carries an id so a thumbnail re-render
 * can be answered while a bigger job is still running.
 */

type Pending = {
	resolve: (message: WorkerResponse) => void
	reject: (error: Error) => void
	progress?: ProgressReporter
}

let worker: Worker | null = null
let ready: Promise<Worker> | null = null
let rejectReady: ((error: Error) => void) | null = null
let readyTimer: number | undefined
let nextId = 1
const pending = new Map<number, Pending>()

function failAll(error: Error) {
	if (readyTimer !== undefined) window.clearTimeout(readyTimer)
	readyTimer = undefined
	rejectReady?.(error)
	rejectReady = null
	ready = null
	for (const entry of pending.values()) entry.reject(error)
	pending.clear()
	worker?.terminate()
	worker = null
}

function ensureWorker(): Promise<Worker> {
	if (ready) return ready

	const created = new Worker(new URL("../pdf.worker.ts", import.meta.url), { type: "module" })
	worker = created

	ready = new Promise<Worker>((resolve, reject) => {
		rejectReady = reject

		created.onmessage = (event: MessageEvent<WorkerResponse>) => {
			const message = event.data

			if (message.type === "ready") {
				if (readyTimer !== undefined) window.clearTimeout(readyTimer)
				readyTimer = undefined
				resolve(created)
				return
			}

			if (message.type === "progress") {
				pending.get(message.id)?.progress?.(message.progress, message.stage)
				return
			}

			const entry = pending.get(message.id)
			pending.delete(message.id)
			if (!entry) return
			if (message.type === "error") entry.reject(new Error(message.message))
			else entry.resolve(message)
		}

		created.onerror = (event) => {
			failAll(new Error(event.message || "The PDF engine could not start."))
		}

		// MuPDF's WebAssembly module is ~10 MB on a cold visit.
		readyTimer = window.setTimeout(() => {
			failAll(new Error("The PDF engine took too long to load. Check your connection and try again."))
		}, 60_000)
	})

	return ready
}

async function send(message: WorkerRequest, progress?: ProgressReporter): Promise<WorkerResponse> {
	const active = await ensureWorker()
	const id = nextId++

	return await new Promise<WorkerResponse>((resolve, reject) => {
		pending.set(id, { resolve, reject, progress })
		try {
			// Source bytes are intentionally copied, not transferred: the page tools
			// keep using them for thumbnail re-renders and later jobs.
			active.postMessage({ ...message, id } as WorkerEnvelope)
		} catch (error) {
			pending.delete(id)
			reject(error instanceof Error ? error : new Error("The job could not be started."))
		}
	})
}

export async function compressWithWorker(file: ArrayBuffer, mode: Mode, progress: ProgressReporter): Promise<WorkerResult> {
	const response = await send({ type: "compress", file, mode }, progress)
	if (response.type !== "compressed") throw new Error("The engine returned an unexpected response.")
	return response.result
}

export async function renderThumbsWithWorker(
	bytes: ArrayBuffer,
	pages: ThumbnailPage[] | "all",
	progress: ProgressReporter,
): Promise<{ pageCount: number; thumbs: Thumbnail[] }> {
	const response = await send({ type: "thumbs", bytes, pages }, progress)
	if (response.type !== "thumbs") throw new Error("The engine returned an unexpected response.")
	return { pageCount: response.pageCount, thumbs: response.thumbs }
}

export async function runPagesWithWorker(
	sources: PageSource[],
	plan: PagePlanItem[],
	outputs: PageOutput[],
	progress: ProgressReporter,
): Promise<{ files: OutputFile[]; notes: string[] }> {
	const response = await send({ type: "pages", sources, plan, outputs }, progress)
	if (response.type !== "files") throw new Error("The engine returned an unexpected response.")
	return { files: response.files, notes: response.notes }
}

export async function inspectWithWorker(bytes: ArrayBuffer, progress: ProgressReporter): Promise<PdfInspection> {
	const response = await send({ type: "inspect", bytes }, progress)
	if (response.type !== "inspected") throw new Error("The engine returned an unexpected response.")
	return response.inspection
}

export async function cleanWithWorker(
	bytes: ArrayBuffer,
	options: CleanOptions,
	progress: ProgressReporter,
): Promise<CleanResult> {
	const response = await send({ type: "clean", bytes, options }, progress)
	if (response.type !== "cleaned") throw new Error("The engine returned an unexpected response.")
	return response.result
}
