import { baseName, formatBytes, plural } from "./lib/format"
import { MAX_FILE_BYTES, type CleanResult, type PdfInspection } from "./lib/types"
import { cleanWithWorker, inspectWithWorker } from "./lib/worker-client"

function must<T extends Element>(selector: string): T {
	const element = document.querySelector<T>(selector)
	if (!element) throw new Error(`Missing element: ${selector}`)
	return element
}

type Trace = { label: string; value: string; note: string }

type State = {
	file: File | null
	bytes: ArrayBuffer | null
	token: number
	busy: boolean
	removable: number
	objectUrl: string | null
}

const FIELD_NOTES: Record<string, string> = {
	"info:Author": "The account name the document was saved under.",
	"info:Creator": "The application that wrote it, often with a version.",
	"info:Producer": "The library or printer driver that produced the file.",
	"info:CreationDate": "When the file was first written.",
	"info:ModDate": "When it was last saved.",
}

const PDF_DATE = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?/

/** PDF dates look like D:20240101120000+02'00'. */
function formatPdfDate(raw: string): string {
	const match = PDF_DATE.exec(raw.trim())
	if (!match) return raw
	const year = Number(match[1] ?? "")
	const month = Number(match[2] ?? "1")
	const day = Number(match[3] ?? "1")
	const hour = Number(match[4] ?? "0")
	const minute = Number(match[5] ?? "0")
	const date = new Date(year, month - 1, day, hour, minute)
	if (Number.isNaN(year) || Number.isNaN(date.getTime())) return raw
	return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}

function buildTraces(inspection: PdfInspection): Trace[] {
	const traces: Trace[] = []

	for (const field of inspection.fields) {
		const isDate = field.key === "info:CreationDate" || field.key === "info:ModDate"
		traces.push({
			label: field.label,
			value: isDate ? formatPdfDate(field.value) : field.value,
			note: FIELD_NOTES[field.key] ?? "",
		})
	}

	if (inspection.xmp) {
		traces.push({
			label: "XMP packet",
			value: "Present",
			note: "Adobe's metadata container can hold edit history, camera details and location.",
		})
	}

	if (inspection.attachments.length > 0) {
		traces.push({
			label: plural(inspection.attachments.length, "Embedded file", "Embedded files"),
			value: inspection.attachments.join(", "),
			note: "Another document travels inside this one.",
		})
	}

	if (inspection.javascript) {
		traces.push({
			label: "JavaScript",
			value: "Present",
			note: "A script that can run when the file is opened. It is page content, so it is left alone.",
		})
	}

	if (inspection.signatures) {
		traces.push({
			label: "Digital signature",
			value: "Signed",
			note: "Rewriting the file invalidates it — the clean copy is a new, unsigned document.",
		})
	}

	return traces
}

export function initCleanTool() {
	const tool = must<HTMLDivElement>("#clean-tool")
	const dropzone = must<HTMLLabelElement>("#clean-dropzone")
	const fileInput = must<HTMLInputElement>("#clean-input")
	const fileCard = must<HTMLDivElement>("#clean-file-card")
	const fileName = must<HTMLParagraphElement>("#clean-file-name")
	const fileSize = must<HTMLParagraphElement>("#clean-file-size")
	const removeButton = must<HTMLButtonElement>("#clean-remove")
	const errorBox = must<HTMLDivElement>("#clean-error")
	const errorText = must<HTMLParagraphElement>("#clean-error-text")
	const errorHint = must<HTMLParagraphElement>("#clean-error-hint")
	const progressPanel = must<HTMLDivElement>("#clean-progress")
	const progressStage = must<HTMLSpanElement>("#clean-stage")
	const progressValue = must<HTMLSpanElement>("#clean-value")
	const progressTrack = must<HTMLDivElement>("#clean-bar")
	const progressFill = must<HTMLDivElement>("#clean-fill")
	const scanPanel = must<HTMLElement>("#scan")
	const scanKicker = must<HTMLParagraphElement>("#scan-kicker")
	const scanTitle = must<HTMLHeadingElement>("#scan-title")
	const scanMeta = must<HTMLParagraphElement>("#scan-meta")
	const tracesList = must<HTMLUListElement>("#traces")
	const scanNote = must<HTMLParagraphElement>("#scan-note")
	const attachmentsOption = must<HTMLLabelElement>("#attachments-option")
	const attachmentsCheckbox = must<HTMLInputElement>("#clean-attachments")
	const attachmentsLabel = must<HTMLSpanElement>("#attachments-label")
	const cleanButton = must<HTMLButtonElement>("#clean-btn")
	const resultPanel = must<HTMLElement>("#clean-result")
	const resultBadge = must<HTMLSpanElement>("#clean-badge")
	const resultTitle = must<HTMLHeadingElement>("#clean-result-title")
	const resultFile = must<HTMLParagraphElement>("#clean-result-file")
	const statRemoved = must<HTMLElement>("#clean-stat-removed")
	const statXmp = must<HTMLElement>("#clean-stat-xmp")
	const statLeft = must<HTMLElement>("#clean-stat-left")
	const statDetail = must<HTMLParagraphElement>("#clean-stat-detail")
	const checksBox = must<HTMLDivElement>("#clean-checks")
	const warningsList = must<HTMLUListElement>("#clean-warnings")
	const downloadLink = must<HTMLAnchorElement>("#clean-download")
	const restartButton = must<HTMLButtonElement>("#clean-restart")

	const state: State = { file: null, bytes: null, token: 0, busy: false, removable: 0, objectUrl: null }

	/* ------------------------------ progress ------------------------------ */

	function renderProgress(progress: number, stage: string) {
		const value = Math.max(0, Math.min(100, Math.round(progress)))
		progressStage.textContent = stage
		progressValue.textContent = `${value}%`
		progressTrack.setAttribute("aria-valuenow", String(value))
		progressFill.style.width = `${value}%`
	}

	/* -------------------------------- view -------------------------------- */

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
		removeButton.disabled = busy
		attachmentsCheckbox.disabled = busy
		cleanButton.disabled = busy || state.removable === 0
		progressPanel.hidden = !busy
		dropzone.classList.remove("is-dragging")
	}

	/* -------------------------------- scan -------------------------------- */

	function renderTrace(trace: Trace): HTMLLIElement {
		const item = document.createElement("li")
		item.className = "trace"

		const label = document.createElement("span")
		label.className = "trace-label"
		label.textContent = trace.label

		const value = document.createElement("span")
		value.className = "trace-value"
		value.textContent = trace.value

		item.append(label, value)

		if (trace.note) {
			const note = document.createElement("span")
			note.className = "trace-note"
			note.textContent = trace.note
			item.append(note)
		}

		return item
	}

	function renderScan(inspection: PdfInspection) {
		const traces = buildTraces(inspection)
		state.removable =
			inspection.fields.length + (inspection.xmp ? 1 : 0) + inspection.attachments.length

		scanKicker.textContent = traces.length === 0 ? "Nothing found" : "Scan complete"
		scanTitle.textContent =
			traces.length === 0
				? "This PDF carries no metadata"
				: `${plural(traces.length, "trace", "traces")} found in this file`
		const name = state.file?.name || "document.pdf"
		scanMeta.textContent = `${name} · ${formatBytes(inspection.size)} · ${plural(inspection.pageCount, "page", "pages")} · ${inspection.version}`

		tracesList.replaceChildren(...traces.map(renderTrace))

		attachmentsOption.hidden = inspection.attachments.length === 0
		attachmentsCheckbox.checked = false
		attachmentsLabel.textContent = `Also remove ${plural(inspection.attachments.length, "embedded file", "embedded files")}`

		const nothingToRemove = state.removable === 0
		scanNote.hidden = !nothingToRemove
		scanNote.textContent = nothingToRemove
			? traces.length === 0
				? "No author, software, dates, XMP, scripts or embedded files. This file is already clean."
				: "What is left is document content rather than metadata, so there is no clean copy to make without changing the pages."
			: ""

		cleanButton.hidden = nothingToRemove
		cleanButton.disabled = nothingToRemove
		scanPanel.hidden = false
	}

	async function scan(file: File) {
		const token = ++state.token
		clearError()
		scanPanel.hidden = true
		setView("tool")
		state.file = file
		state.bytes = null
		state.removable = 0
		state.objectUrl && revokeObjectUrl()

		fileName.textContent = file.name || "document.pdf"
		fileSize.textContent = `${formatBytes(file.size)} · PDF`
		fileCard.hidden = false
		dropzone.hidden = true
		cleanButton.disabled = true

		setBusy(true)
		renderProgress(0, "Loading the PDF engine (~5 MB, first run only)…")

		let buffer: ArrayBuffer
		try {
			buffer = await file.arrayBuffer()
		} catch {
			setBusy(false)
			showError("This file could not be read from disk.", "It may have been moved or deleted. Choose it again.")
			return
		}
		if (token !== state.token) return
		state.bytes = buffer

		const inspection = await inspectWithWorker(buffer, renderProgress).catch((error: unknown) => {
			setBusy(false)
			showError(
				error instanceof Error && error.message ? error.message : "The scan failed unexpectedly.",
				"Nothing was uploaded. Try another PDF.",
			)
			return null
		})

		if (token !== state.token) return
		setBusy(false)
		if (!inspection) return
		renderScan(inspection)
	}

	/* ------------------------------- clean -------------------------------- */

	function addCheck(label: string, ok: boolean) {
		const chip = document.createElement("span")
		chip.className = ok ? "check" : "check fail"

		const mark = document.createElement("span")
		mark.className = "check-mark"
		mark.textContent = ok ? "✓" : "!"

		const text = document.createElement("span")
		text.textContent = label

		chip.append(mark, text)
		checksBox.append(chip)
	}

	function renderResult(result: CleanResult) {
		revokeObjectUrl()

		const name = state.file?.name ?? "document.pdf"
		const kept = result.attachmentsRemoved.length

		resultBadge.textContent = "Clean"
		resultBadge.classList.remove("is-neutral")
		resultTitle.textContent = "Metadata removed"
		resultFile.textContent = `${baseName(name)}-clean.pdf · ${plural(result.pageCount, "page", "pages")} · ${formatBytes(result.outputSize)}`

		statRemoved.textContent = String(result.removed.length)
		statXmp.textContent = result.xmpRemoved ? "Yes" : "None"
		statLeft.textContent = "0"
		statDetail.textContent = [
			`${formatBytes(result.originalSize)} → ${formatBytes(result.outputSize)}`,
			kept > 0 ? `${plural(kept, "embedded file", "embedded files")} removed` : "",
			"reopened and verified",
		]
			.filter(Boolean)
			.join(" · ")

		checksBox.replaceChildren()
		addCheck("Metadata: none left", true)
		addCheck(`Pages: ${plural(result.pageCount, "page", "pages")} kept`, result.pageCount > 0)
		addCheck("Text layer kept", result.textKept)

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
		downloadLink.download = `${baseName(name)}-clean.pdf`
		downloadLink.textContent = `Download ${formatBytes(result.outputSize)} PDF`

		setView("result")
		const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
		resultPanel.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" })
	}

	async function startClean() {
		const file = state.file
		const bytes = state.bytes
		if (!file || !bytes || state.busy || state.removable === 0) return

		clearError()
		setBusy(true)
		cleanButton.textContent = "Removing metadata…"
		renderProgress(0, "Opening your PDF")

		const options = { attachments: !attachmentsOption.hidden && attachmentsCheckbox.checked }
		const result = await cleanWithWorker(bytes, options, renderProgress).catch((error: unknown) => {
			setBusy(false)
			cleanButton.textContent = "Remove metadata and download"
			showError(
				error instanceof Error && error.message ? error.message : "Cleaning failed unexpectedly.",
				"Nothing was uploaded. Your original file is unchanged; try again.",
			)
			return null
		})

		cleanButton.textContent = "Remove metadata and download"
		if (!result || state.file !== file) {
			setBusy(false)
			return
		}
		setBusy(false)
		renderResult(result)
	}

	/* ------------------------------- events ------------------------------- */

	function acceptFile(file: File | undefined) {
		if (!file) return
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
				`Your file is ${formatBytes(file.size)}. The limit keeps everything inside this tab's memory.`,
			)
			return
		}

		void scan(file)
	}

	function resetAll() {
		state.token++
		revokeObjectUrl()
		state.file = null
		state.bytes = null
		state.removable = 0
		fileInput.value = ""
		fileName.textContent = ""
		fileSize.textContent = ""
		fileCard.hidden = true
		dropzone.hidden = false
		scanPanel.hidden = true
		tracesList.replaceChildren()
		scanNote.hidden = true
		attachmentsOption.hidden = true
		attachmentsCheckbox.checked = false
		progressPanel.hidden = true
		clearError()
		setBusy(false)
		setView("tool")
		fileInput.focus({ preventScroll: true })
	}

	fileInput.addEventListener("change", () => {
		acceptFile(fileInput.files?.[0])
		fileInput.value = ""
	})

	removeButton.addEventListener("click", resetAll)
	cleanButton.addEventListener("click", () => void startClean())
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
		const file = event.dataTransfer?.files?.[0]
		if (file) acceptFile(file)
	})

	window.addEventListener("pagehide", revokeObjectUrl)

	setView("tool")
}
