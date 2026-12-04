import "./styles.css"
import { formatBytes, formatPercent, outputFilename, plural } from "./lib/format"
import { MAX_FILE_BYTES, MODES, type Mode, type WorkerRequest, type WorkerResponse, type WorkerResult } from "./lib/types"

function must<T extends Element>(selector: string): T {
	const element = document.querySelector<T>(selector)
	if (!element) throw new Error(`Missing element: ${selector}`)
	return element
}

const dropzone = must<HTMLLabelElement>("#dropzone")
const fileInput = must<HTMLInputElement>("#file-input")
const fileCard = must<HTMLDivElement>("#file-card")
const fileNameEl = must<HTMLParagraphElement>("#file-name")
const fileSizeEl = must<HTMLParagraphElement>("#file-size")
const removeFileButton = must<HTMLButtonElement>("#remove-file")
const modeGrid = must<HTMLDivElement>("#mode-grid")
const compressButton = must<HTMLButtonElement>("#compress-btn")
const progressPanel = must<HTMLDivElement>("#progress")
const progressStage = must<HTMLSpanElement>("#progress-stage")
const progressValue = must<HTMLSpanElement>("#progress-value")
const progressTrack = must<HTMLDivElement>("#progress-bar")
const progressFill = must<HTMLDivElement>("#progress-fill")
const errorBox = must<HTMLDivElement>("#error")
const errorText = must<HTMLParagraphElement>("#error-text")
const errorHint = must<HTMLParagraphElement>("#error-hint")
const tool = must<HTMLDivElement>("#tool")
const resultPanel = must<HTMLElement>("#result")
const resultBadge = must<HTMLSpanElement>("#result-badge")
const resultTitle = must<HTMLHeadingElement>("#result-title")
const resultFile = must<HTMLParagraphElement>("#result-file")
const statBefore = must<HTMLElement>("#stat-before")
const statAfter = must<HTMLElement>("#stat-after")
const statSaved = must<HTMLElement>("#stat-saved")
const statDetail = must<HTMLParagraphElement>("#stat-detail")
const checksBox = must<HTMLDivElement>("#result-checks")
const warningsList = must<HTMLUListElement>("#warnings")
const downloadLink = must<HTMLAnchorElement>("#download")
const restartButton = must<HTMLButtonElement>("#restart")

type State = {
	file: File | null
	mode: Mode
	busy: boolean
	result: WorkerResult | null
	objectUrl: string | null
}

const state: State = { file: null, mode: "balanced", busy: false, result: null, objectUrl: null }
const modeInputs: HTMLInputElement[] = []

/* ------------------------------ worker ------------------------------ */

type ReadyWaiter = { resolve: (worker: Worker) => void; reject: (error: Error) => void }

let worker: Worker | null = null
let workerReady = false
let readyWaiters: ReadyWaiter[] = []
let readyTimer: number | undefined
let pendingJob: { resolve: (result: WorkerResult) => void; reject: (error: Error) => void } | null = null
let firstProgressSeen = false

function failWorker(error: Error) {
	if (readyTimer !== undefined) window.clearTimeout(readyTimer)
	readyTimer = undefined
	const waiters = readyWaiters
	readyWaiters = []
	for (const waiter of waiters) waiter.reject(error)
	const job = pendingJob
	pendingJob = null
	job?.reject(error)
	worker?.terminate()
	worker = null
	workerReady = false
}

/**
 * The worker's engine is a 10 MB WebAssembly module. Messages sent while it is
 * still evaluating are dropped, so jobs wait for its "ready" signal.
 */
function getWorker(): Promise<Worker> {
	if (!worker) {
		const created = new Worker(new URL("./compress.worker.ts", import.meta.url), { type: "module" })
		worker = created
		workerReady = false
		created.onmessage = (event: MessageEvent<WorkerResponse>) => {
			const message = event.data
			if (message.type === "ready") {
				workerReady = true
				if (readyTimer !== undefined) window.clearTimeout(readyTimer)
				readyTimer = undefined
				const waiters = readyWaiters
				readyWaiters = []
				for (const waiter of waiters) waiter.resolve(created)
				return
			}
			if (message.type === "progress") {
				firstProgressSeen = true
				progressPanel.classList.remove("is-indeterminate")
				renderProgress(message.progress, message.stage)
				return
			}
			const job = pendingJob
			pendingJob = null
			if (!job) return
			if (message.type === "done") job.resolve(message.result)
			else job.reject(new Error(message.message))
		}
		created.onerror = (event) => {
			failWorker(new Error(event.message || "The compression engine could not start."))
		}
		readyTimer = window.setTimeout(() => {
			failWorker(new Error("The compression engine took too long to load. Check your connection and try again."))
		}, 60_000)
	}
	if (workerReady) return Promise.resolve(worker)
	return new Promise<Worker>((resolve, reject) => {
		readyWaiters.push({ resolve, reject })
	})
}

function renderProgress(progress: number, stage: string) {
	const value = Math.max(0, Math.min(100, Math.round(progress)))
	progressStage.textContent = stage
	progressValue.textContent = `${value}%`
	progressTrack.setAttribute("aria-valuenow", String(value))
	progressFill.style.width = `${value}%`
}

/* ------------------------------ modes ------------------------------ */

for (const info of MODES) {
	const label = document.createElement("label")
	label.className = "mode"

	const input = document.createElement("input")
	input.type = "radio"
	input.name = "mode"
	input.value = info.id
	input.className = "sr-only"
	input.checked = info.id === state.mode

	const body = document.createElement("span")
	body.className = "mode-body"

	const top = document.createElement("span")
	top.className = "mode-top"

	const name = document.createElement("span")
	name.className = "mode-name"
	name.textContent = info.name

	const tag = document.createElement("span")
	tag.className = "mode-tag"
	tag.textContent = info.tag

	const description = document.createElement("span")
	description.className = "mode-desc"
	description.textContent = info.description

	top.append(name, tag)
	body.append(top, description)
	label.append(input, body)

	input.addEventListener("change", () => {
		if (!input.checked) return
		state.mode = info.id
	})

	modeGrid.append(label)
	modeInputs.push(input)
}

/* ------------------------------ view ------------------------------ */

function setView(view: "tool" | "result") {
	tool.hidden = view === "result"
	resultPanel.hidden = view !== "result"
}

function showError(message: string, hint = "") {
	errorText.textContent = message
	errorHint.textContent = hint
	errorHint.hidden = !hint
	errorBox.hidden = false
}

function clearError() {
	errorBox.hidden = true
}

function revokeObjectUrl() {
	if (state.objectUrl) {
		URL.revokeObjectURL(state.objectUrl)
		state.objectUrl = null
	}
}

function setBusy(busy: boolean) {
	state.busy = busy
	for (const input of modeInputs) input.disabled = busy
	removeFileButton.disabled = busy
	compressButton.disabled = busy || !state.file
	compressButton.textContent = busy ? "Compressing…" : "Compress PDF"
	progressPanel.hidden = !busy
	dropzone.classList.remove("is-dragging")
}

function acceptFile(file: File | undefined) {
	if (!file) return
	clearError()
	setView("tool")

	const name = file.name || "document.pdf"
	const looksLikePdf = file.type === "application/pdf" || /\.pdf$/i.test(name)

	if (!looksLikePdf) {
		showError("That file isn't a PDF.", "Choose a file ending in .pdf. Nothing was uploaded.")
		return
	}
	if (file.size === 0) {
		showError("That PDF is empty.", "Choose a PDF with at least one page.")
		return
	}
	if (file.size > MAX_FILE_BYTES) {
		showError(
			"That PDF is too big — the limit is 100 MB.",
			`Your file is ${formatBytes(file.size)}. The limit keeps everything inside this tab's memory — try a smaller export or split the document.`,
		)
		return
	}

	state.file = file
	fileNameEl.textContent = name
	fileSizeEl.textContent = `${formatBytes(file.size)} · PDF`
	fileCard.hidden = false
	dropzone.hidden = true
	compressButton.disabled = false
	progressPanel.hidden = true
	renderProgress(0, "")
}

function resetAll() {
	revokeObjectUrl()
	state.file = null
	state.result = null
	fileInput.value = ""
	fileNameEl.textContent = ""
	fileSizeEl.textContent = ""
	fileCard.hidden = true
	dropzone.hidden = false
	compressButton.disabled = true
	warningsList.replaceChildren()
	checksBox.replaceChildren()
	clearError()
	setBusy(false)
	setView("tool")
	fileInput.focus({ preventScroll: true })
}

/* ------------------------------ compress ------------------------------ */

async function startCompression() {
	const file = state.file
	if (!file || state.busy) return

	clearError()
	setBusy(true)
	firstProgressSeen = false
	progressPanel.classList.add("is-indeterminate")
	renderProgress(0, workerReady ? "Preparing…" : "Loading the compression engine (~5 MB, first run only)…")

	let currentWorker: Worker
	try {
		currentWorker = await getWorker()
	} catch (error) {
		setBusy(false)
		progressPanel.hidden = true
		showError(
			error instanceof Error ? error.message : "The compression engine could not start.",
			"Nothing was uploaded. Check your connection and try again.",
		)
		return
	}
	if (state.file !== file) return
	renderProgress(1, "Reading your PDF…")

	let buffer: ArrayBuffer
	try {
		buffer = await file.arrayBuffer()
	} catch {
		setBusy(false)
		progressPanel.hidden = true
		showError("This file could not be read from disk.", "It may have been moved or deleted. Choose it again.")
		return
	}

	const result = await new Promise<WorkerResult>((resolve, reject) => {
		pendingJob = { resolve, reject }
		try {
			currentWorker.postMessage({ type: "compress", file: buffer, mode: state.mode } satisfies WorkerRequest, [buffer])
		} catch (error) {
			pendingJob = null
			reject(error instanceof Error ? error : new Error("The worker could not be started."))
		}
	}).catch((error: unknown) => {
		setBusy(false)
		showError(
			error instanceof Error && error.message ? error.message : "Compression failed unexpectedly.",
			"Nothing was uploaded. Try another PDF or a different mode.",
		)
		return null
	})

	if (!result || state.file !== file) return
	setBusy(false)
	progressPanel.hidden = true
	if (!firstProgressSeen) progressPanel.classList.remove("is-indeterminate")
	renderResult(result)
}

function renderResult(result: WorkerResult) {
	revokeObjectUrl()
	state.result = result

	const name = state.file?.name ?? "document.pdf"
	const savedBytes = Math.max(0, result.originalSize - result.outputSize)
	const details: string[] = [plural(result.pageCount, "page", "pages")]
	if (!result.keptOriginal) details.unshift(`Saved ${formatBytes(savedBytes)}`)
	if (result.imagesRecompressed > 0) {
		details.push(`${plural(result.imagesRecompressed, "image", "images")} optimised`)
	}

	resultBadge.textContent = result.keptOriginal ? "No change" : "Done"
	resultBadge.classList.toggle("is-neutral", result.keptOriginal)
	resultTitle.textContent = result.keptOriginal ? "Your original PDF was kept" : "Your PDF is smaller"
	resultFile.textContent = `${outputFilename(name, state.mode)} · ${details.join(" · ")}`
	statBefore.textContent = formatBytes(result.originalSize)
	statAfter.textContent = formatBytes(result.outputSize)
	statSaved.textContent = formatPercent(result.savedPercent)
	statDetail.textContent = result.keptOriginal
		? "The compressed version was not smaller (or not safe to swap in), so the file you downloaded is unchanged."
		: `That's ${formatBytes(savedBytes)} less data to send, store and open.`

	checksBox.replaceChildren()
	const labels: Array<[keyof WorkerResult["checks"], string]> = [
		["text", "Text layer"],
		["links", "Links"],
		["tags", "Accessibility tags"],
		["metadata", "Metadata"],
	]
	for (const [key, label] of labels) {
		const kept = result.checks[key]
		const chip = document.createElement("span")
		chip.className = kept ? "check" : "check fail"
		const mark = document.createElement("span")
		mark.className = "check-mark"
		mark.textContent = kept ? "✓" : "!"
		const text = document.createElement("span")
		text.textContent = kept ? label : `${label} lost`
		chip.append(mark, text)
		checksBox.append(chip)
	}

	warningsList.replaceChildren()
	for (const warning of result.warnings) {
		const item = document.createElement("li")
		item.textContent = warning
		warningsList.append(item)
	}
	warningsList.hidden = result.warnings.length === 0

	const blob = new Blob([result.bytes], { type: "application/pdf" })
	state.objectUrl = URL.createObjectURL(blob)
	downloadLink.href = state.objectUrl
	downloadLink.download = outputFilename(name, state.mode)
	downloadLink.textContent = `Download ${formatBytes(result.outputSize)} PDF`

	setView("result")
	const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
	resultPanel.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" })
}

/* ------------------------------ events ------------------------------ */

fileInput.addEventListener("change", () => {
	acceptFile(fileInput.files?.[0])
	fileInput.value = ""
})

removeFileButton.addEventListener("click", resetAll)
compressButton.addEventListener("click", () => void startCompression())
restartButton.addEventListener("click", resetAll)

dropzone.addEventListener("dragenter", (event) => {
	event.preventDefault()
	dropzone.classList.add("is-dragging")
})

dropzone.addEventListener("dragover", (event) => {
	event.preventDefault()
	dropzone.classList.add("is-dragging")
})

dropzone.addEventListener("dragleave", (event) => {
	if (!dropzone.contains(event.relatedTarget as Node | null)) dropzone.classList.remove("is-dragging")
})

dropzone.addEventListener("drop", (event) => {
	event.preventDefault()
	dropzone.classList.remove("is-dragging")
	const files = event.dataTransfer?.files
	if (!files || files.length === 0) return
	if (files.length > 1) {
		showError("One PDF at a time.", "Pick a single file — batch compression isn't part of LocalPDF.")
		return
	}
	acceptFile(files[0])
})

window.addEventListener("dragover", (event) => event.preventDefault())
window.addEventListener("drop", (event) => event.preventDefault())
window.addEventListener("pagehide", revokeObjectUrl)

setView("tool")
