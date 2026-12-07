import { baseName, formatBytes, plural } from "./lib/format"
import { MAX_FILE_BYTES, type OutputFile, type PageOutput, type PagePlanItem, type PageSource } from "./lib/types"
import { renderThumbsWithWorker, runPagesWithWorker } from "./lib/worker-client"

export type PagesTool = "organize" | "merge" | "split"

type Copy = { title: string; intro: string; run: string; result: string; hint: string }

const COPY: Record<PagesTool, Copy> = {
	organize: {
		title: "Organize pages",
		intro: "Drag pages into a new order, rotate them, or remove the ones you don't need — then save a new PDF.",
		run: "Save PDF",
		result: "Your PDF is ready",
		hint: "PDF only · up to 100 MB · up to 200 pages · stays on this device",
	},
	merge: {
		title: "Merge PDFs",
		intro: "Add two or more PDFs, arrange the pages across files, then build a single document.",
		run: "Merge PDFs",
		result: "Your PDFs are merged",
		hint: "PDF only · up to 100 MB each · 200 pages total · stays on this device",
	},
	split: {
		title: "Split a PDF",
		intro: "Pick page ranges and each one becomes its own PDF. Reorder or drop pages above if you need to.",
		run: "Split PDF",
		result: "Your files are ready",
		hint: "PDF only · up to 100 MB · up to 200 pages · stays on this device",
	},
}

type LoadedDoc = {
	id: number
	name: string
	pageCount: number
	bytes: ArrayBuffer
	thumbs: Map<number, string>
}

type PageRef = { docId: number; page: number; rotate: number }

function must<T extends Element>(selector: string): T {
	const element = document.querySelector<T>(selector)
	if (!element) throw new Error(`Missing element: ${selector}`)
	return element
}

function svg(path: string): SVGSVGElement {
	const ns = "http://www.w3.org/2000/svg"
	const element = document.createElementNS(ns, "svg")
	element.setAttribute("viewBox", "0 0 24 24")
	element.setAttribute("width", "14")
	element.setAttribute("height", "14")
	element.setAttribute("fill", "none")
	element.setAttribute("stroke", "currentColor")
	element.setAttribute("stroke-width", "2")
	element.setAttribute("stroke-linecap", "round")
	element.setAttribute("stroke-linejoin", "round")
	element.setAttribute("aria-hidden", "true")
	const shape = document.createElementNS(ns, "path")
	shape.setAttribute("d", path)
	element.append(shape)
	return element
}

type Range = { from: number; to: number }

function parseRanges(text: string): { ok: true; ranges: Range[] } | { ok: false; message: string } {
	const cleaned = text.replace(/\s+/g, "")
	if (!cleaned) return { ok: false, message: "Type page numbers, for example 1-3, 5 or 8-10." }

	const ranges: Range[] = []
	for (const part of cleaned.split(",")) {
		if (!part) continue
		const match = /^(\d+)(?:-(\d+))?$/.exec(part)
		if (!match) return { ok: false, message: `"${part}" is not a page or a range. Use forms like 3 or 4-9.` }
		const from = Number(match[1])
		const to = match[2] ? Number(match[2]) : from
		if (from < 1 || to < 1) return { ok: false, message: "Pages start at 1." }
		if (from > to) return { ok: false, message: `"${part}" ends before it starts.` }
		ranges.push({ from, to })
	}

	if (ranges.length === 0) return { ok: false, message: "Type at least one page or range." }
	if (ranges.length > 50) return { ok: false, message: "That would create more than 50 files. Group pages into wider ranges." }
	return { ok: true, ranges }
}

export function initPagesTool() {
	const panel = must<HTMLDivElement>("#panel-pages")
	const actions = must<HTMLDivElement>("#pages-actions")
	const titleEl = must<HTMLHeadingElement>("#pages-title")
	const introEl = must<HTMLParagraphElement>("#pages-intro")
	const drop = must<HTMLLabelElement>("#pages-drop")
	const dropTitle = must<HTMLSpanElement>("#pages-drop-title")
	const input = must<HTMLInputElement>("#pages-input")
	const hintEl = must<HTMLSpanElement>("#pages-hint")
	const filesBox = must<HTMLDivElement>("#pages-files")
	const grid = must<HTMLDivElement>("#thumb-grid")
	const statusEl = must<HTMLParagraphElement>("#thumbs-status")
	const splitBlock = must<HTMLDivElement>("#split-block")
	const rangesInput = must<HTMLInputElement>("#split-ranges")
	const eachButton = must<HTMLButtonElement>("#split-each")
	const runButton = must<HTMLButtonElement>("#pages-run")
	const progressPanel = must<HTMLDivElement>("#pages-progress")
	const progressStage = must<HTMLSpanElement>("#pages-stage")
	const progressValue = must<HTMLSpanElement>("#pages-value")
	const progressFill = must<HTMLDivElement>("#pages-fill")
	const errorBox = must<HTMLDivElement>("#pages-error")
	const errorText = must<HTMLParagraphElement>("#pages-error-text")
	const errorHint = must<HTMLParagraphElement>("#pages-error-hint")
	const resultPanel = must<HTMLElement>("#pages-result")
	const resultTitle = must<HTMLHeadingElement>("#pages-result-title")
	const resultMeta = must<HTMLParagraphElement>("#pages-result-meta")
	const downloads = must<HTMLDivElement>("#pages-downloads")
	const notesList = must<HTMLUListElement>("#pages-notes")
	const restartButton = must<HTMLButtonElement>("#pages-restart")

	const requested = panel.dataset.activeTool
	const tool: PagesTool = requested === "merge" || requested === "split" ? requested : "organize"
	let docs: LoadedDoc[] = []
	let plan: PageRef[] = []
	let busy = false
	let nextDocId = 1
	let dragIndex: number | null = null
	let downloadUrls: string[] = []

	/* ------------------------------ rendering ------------------------------ */

	function renderProgress(progress: number, stage: string) {
		const value = Math.max(0, Math.min(100, Math.round(progress)))
		progressStage.textContent = stage
		progressValue.textContent = `${value}%`
		progressFill.style.width = `${value}%`
	}

	function setBusy(next: boolean) {
		busy = next
		runButton.disabled = next || !canRun()
		runButton.textContent = next ? "Working…" : COPY[tool].run
		progressPanel.hidden = !next
		input.disabled = next
		eachButton.disabled = next
		rangesInput.disabled = next
		drop.classList.remove("is-dragging")
	}

	function showError(title: string, hint = "") {
		errorText.textContent = title
		errorHint.textContent = hint
		errorHint.hidden = !hint
		errorBox.hidden = false
	}

	function clearError() {
		errorBox.hidden = true
	}

	function releaseDownloads() {
		for (const url of downloadUrls) URL.revokeObjectURL(url)
		downloadUrls = []
	}

	function clearDocs() {
		for (const doc of docs) for (const url of doc.thumbs.values()) URL.revokeObjectURL(url)
		docs = []
		plan = []
	}

	function reset() {
		clearDocs()
		releaseDownloads()
		filesBox.replaceChildren()
		grid.replaceChildren()
		downloads.replaceChildren()
		notesList.replaceChildren()
		input.value = ""
		rangesInput.value = ""
		statusEl.textContent = ""
		clearError()
		resultPanel.hidden = true
		actions.hidden = false
		render()
	}

	function render() {
		drop.hidden = tool !== "merge" && docs.length > 0
		filesBox.hidden = docs.length === 0
		dropTitle.textContent = tool === "merge" && docs.length > 0 ? "Add another PDF" : "Drop your PDF here"

		renderFiles()
		renderGrid()

		if (!busy) {
			runButton.disabled = !canRun()
			runButton.textContent = COPY[tool].run
		}
	}

	function renderFiles() {
		filesBox.replaceChildren()
		for (const doc of docs) {
			const card = document.createElement("div")
			card.className = "file-card"

			const icon = document.createElement("span")
			icon.className = "file-icon"
			icon.append(svg("M7 3h7l4 4v14H7z"))

			const meta = document.createElement("div")
			meta.className = "file-meta"
			const name = document.createElement("p")
			name.className = "file-name"
			name.textContent = doc.name
			const size = document.createElement("p")
			size.className = "file-size"
			size.textContent = `${plural(doc.pageCount, "page", "pages")} · ${formatBytes(doc.bytes.byteLength)}`
			meta.append(name, size)

			const remove = document.createElement("button")
			remove.type = "button"
			remove.className = "icon-button"
			remove.setAttribute("aria-label", `Remove ${doc.name}`)
			remove.append(svg("M6 6l12 12M18 6 6 18"))
			remove.addEventListener("click", () => {
				docs = docs.filter((entry) => entry.id !== doc.id)
				plan = plan.filter((ref) => ref.docId !== doc.id)
				for (const url of doc.thumbs.values()) URL.revokeObjectURL(url)
				doc.thumbs.clear()
				render()
			})

			card.append(icon, meta, remove)
			filesBox.append(card)
		}
	}

	function buildCard(index: number, ref: PageRef): HTMLElement {
		const doc = docs.find((entry) => entry.id === ref.docId)
		const card = document.createElement("figure")
		card.className = "page-card"
		card.draggable = true

		const media = document.createElement("div")
		media.className = "page-media"
		const img = document.createElement("img")
		img.alt = `Page ${ref.page + 1}${doc ? ` of ${doc.name}` : ""}`
		img.loading = "lazy"
		const src = doc?.thumbs.get(ref.page)
		if (src) img.src = src
		media.append(img)

		const rotation = ((ref.rotate % 360) + 360) % 360
		if (rotation !== 0) {
			const badge = document.createElement("span")
			badge.className = "page-rot"
			badge.textContent = `${rotation}°`
			media.append(badge)
		}

		const caption = document.createElement("figcaption")
		caption.className = "page-caption"

		const label = document.createElement("span")
		label.className = "page-label"
		label.textContent = `Page ${ref.page + 1}`

		const actionsRow = document.createElement("div")
		actionsRow.className = "page-card-actions"

		const rotateLeft = document.createElement("button")
		rotateLeft.type = "button"
		rotateLeft.className = "icon-button"
		rotateLeft.setAttribute("aria-label", `Rotate page ${ref.page + 1} left`)
		rotateLeft.append(svg("M3 10a9 9 0 1 1 3 6"))
		rotateLeft.addEventListener("click", () => rotate(index, -90))

		const rotateRight = document.createElement("button")
		rotateRight.type = "button"
		rotateRight.className = "icon-button"
		rotateRight.setAttribute("aria-label", `Rotate page ${ref.page + 1} right`)
		rotateRight.append(svg("M21 10a9 9 0 1 0-3 6"))
		rotateRight.addEventListener("click", () => rotate(index, 90))

		const remove = document.createElement("button")
		remove.type = "button"
		remove.className = "icon-button"
		remove.setAttribute("aria-label", `Remove page ${ref.page + 1}`)
		remove.append(svg("M6 6l12 12M18 6 6 18"))
		remove.addEventListener("click", () => {
			plan = plan.filter((_, position) => position !== index)
			render()
		})

		actionsRow.append(rotateLeft, rotateRight, remove)
		caption.append(label, actionsRow)
		card.append(media, caption)

		card.addEventListener("dragstart", (event) => {
			dragIndex = index
			card.classList.add("is-dragging")
			if (event.dataTransfer) {
				event.dataTransfer.effectAllowed = "move"
				event.dataTransfer.setData("text/plain", String(index))
			}
		})

		card.addEventListener("dragend", () => {
			dragIndex = null
			card.classList.remove("is-dragging")
			for (const other of grid.querySelectorAll(".is-drop-target")) other.classList.remove("is-drop-target")
		})

		card.addEventListener("dragover", (event) => {
			if (dragIndex === null || dragIndex === index) return
			event.preventDefault()
			card.classList.add("is-drop-target")
		})

		card.addEventListener("dragleave", () => card.classList.remove("is-drop-target"))

		card.addEventListener("drop", (event) => {
			event.preventDefault()
			card.classList.remove("is-drop-target")
			const raw = dragIndex ?? Number(event.dataTransfer?.getData("text/plain"))
			if (!Number.isInteger(raw) || raw === index) return
			movePage(raw, index)
		})

		return card
	}

	function renderGrid() {
		grid.replaceChildren()
		for (let index = 0; index < plan.length; index++) {
			const ref = plan[index]
			if (!ref) continue
			grid.append(buildCard(index, ref))
		}
	}

	function movePage(from: number, to: number) {
		const [moved] = plan.splice(from, 1)
		if (!moved) return
		plan.splice(to, 0, moved)
		dragIndex = null
		render()
	}

	async function rotate(index: number, delta: number) {
		const ref = plan[index]
		if (!ref || busy) return
		const doc = docs.find((entry) => entry.id === ref.docId)
		if (!doc) return

		ref.rotate = (((ref.rotate + delta) % 360) + 360) % 360
		render()

		try {
			const { thumbs } = await renderThumbsWithWorker(doc.bytes, [{ page: ref.page, rotate: ref.rotate }], () => undefined)
			const thumb = thumbs[0]
			if (!thumb) return
			const previous = doc.thumbs.get(ref.page)
			if (previous) URL.revokeObjectURL(previous)
			doc.thumbs.set(ref.page, URL.createObjectURL(new Blob([thumb.png], { type: "image/png" })))
			render()
		} catch {
			// The rotation still applies to the saved file; the preview just stays as it was.
		}
	}

	/* -------------------------------- input -------------------------------- */

	function validate(file: File): { title: string; hint: string } | null {
		const looksLikePdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name)
		if (!looksLikePdf) return { title: `"${file.name}" isn't a PDF.`, hint: "Only .pdf files can be added. Nothing was uploaded." }
		if (file.size === 0) return { title: `"${file.name}" is empty.`, hint: "Choose a PDF with at least one page." }
		if (file.size > MAX_FILE_BYTES) {
			return { title: `"${file.name}" is too big.`, hint: `The limit is 100 MB per file — this one is ${formatBytes(file.size)}.` }
		}
		return null
	}

	async function addDoc(file: File) {
		setBusy(true)
		statusEl.textContent = `Opening ${file.name}…`
		try {
			const bytes = await file.arrayBuffer()
			const { pageCount, thumbs } = await renderThumbsWithWorker(bytes, "all", renderProgress)
			const doc: LoadedDoc = { id: nextDocId++, name: file.name || "document.pdf", pageCount, bytes, thumbs: new Map() }
			for (const thumb of thumbs) {
				doc.thumbs.set(thumb.page, URL.createObjectURL(new Blob([thumb.png], { type: "image/png" })))
			}
			docs.push(doc)
			for (let page = 0; page < pageCount; page++) plan.push({ docId: doc.id, page, rotate: 0 })
			if (tool === "split" && !rangesInput.value.trim()) rangesInput.value = pageCount === 1 ? "1" : `1-${pageCount}`
			statusEl.textContent = ""
			clearError()
		} catch (error) {
			statusEl.textContent = ""
			showError(
				error instanceof Error && error.message ? error.message : "That PDF could not be opened.",
				"Nothing was uploaded. Try another file.",
			)
		} finally {
			setBusy(false)
			progressPanel.hidden = true
			render()
		}
	}

	async function acceptFiles(list: FileList | File[] | null | undefined) {
		if (!list || busy) return
		const incoming = Array.from(list)
		if (incoming.length === 0) return

		clearError()
		if (tool !== "merge") {
			incoming.splice(1)
			reset()
		}

		for (const file of incoming) {
			const problem = validate(file)
			if (problem) {
				showError(problem.title, problem.hint)
				continue
			}
			await addDoc(file)
		}
	}

	/* --------------------------------- run --------------------------------- */

	function canRun(): boolean {
		if (plan.length === 0) return false
		if (tool === "merge") return docs.length >= 2
		if (tool === "split") return parseRanges(rangesInput.value).ok
		return docs.length === 1
	}

	function buildOutputs(): PageOutput[] | null {
		if (plan.length === 0) {
			showError("There are no pages left.", "Add a PDF, or keep at least one page.")
			return null
		}

		const all = plan.map((_, index) => index)
		const first = docs[0]
		const base = baseName(first?.name ?? "document")

		if (tool === "merge") {
			if (docs.length < 2) {
				showError("Add at least two PDFs to merge.", "Use Organize to rearrange a single file.")
				return null
			}
			return [{ name: docs.length === 2 ? `${base}-merged.pdf` : "merged.pdf", items: all }]
		}

		if (tool === "organize") return [{ name: `${base}-organized.pdf`, items: all }]

		const parsed = parseRanges(rangesInput.value)
		if (!parsed.ok) {
			showError("Those page ranges don't make sense.", parsed.message)
			return null
		}

		const outputs: PageOutput[] = []
		for (const range of parsed.ranges) {
			if (range.from > plan.length) {
				showError(`There is no page ${range.from}.`, `The document has ${plural(plan.length, "page", "pages")} after your edits.`)
				return null
			}
			const last = Math.min(range.to, plan.length)
			const items: number[] = []
			for (let page = range.from; page <= last; page++) items.push(page - 1)
			const label = range.from === last ? `page-${range.from}` : `pages-${range.from}-${last}`
			outputs.push({ name: `${base}-${label}.pdf`, items })
		}
		return outputs
	}

	function showResult(files: OutputFile[], notes: string[]) {
		releaseDownloads()
		actions.hidden = true
		resultPanel.hidden = false

		resultTitle.textContent = COPY[tool].result
		resultMeta.textContent = `${plural(files.length, "file", "files")} · ${formatBytes(files.reduce((sum, file) => sum + file.bytes.byteLength, 0))}`

		downloads.replaceChildren()
		for (const file of files) {
			const row = document.createElement("div")
			row.className = "download-row"

			const meta = document.createElement("div")
			meta.className = "download-meta"
			const name = document.createElement("p")
			name.className = "file-name"
			name.textContent = file.name
			const size = document.createElement("p")
			size.className = "file-size"
			size.textContent = formatBytes(file.bytes.byteLength)
			meta.append(name, size)

			const url = URL.createObjectURL(new Blob([file.bytes], { type: "application/pdf" }))
			downloadUrls.push(url)
			const link = document.createElement("a")
			link.className = "button primary"
			link.href = url
			link.download = file.name
			link.textContent = "Download"

			row.append(meta, link)
			downloads.append(row)
		}

		notesList.replaceChildren()
		for (const note of notes) {
			const item = document.createElement("li")
			item.textContent = note
			notesList.append(item)
		}
		if (files.length > 3) {
			const item = document.createElement("li")
			item.textContent = `Your browser may ask permission to download ${files.length} files — allow it to save them all.`
			notesList.append(item)
		}
		notesList.hidden = notesList.childElementCount === 0

		const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
		resultPanel.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" })
	}

	async function run() {
		if (busy) return
		clearError()
		const outputs = buildOutputs()
		if (!outputs) return

		const indexById = new Map(docs.map((doc, index) => [doc.id, index]))
		const sources: PageSource[] = docs.map((doc) => ({ name: doc.name, bytes: doc.bytes }))
		const items: PagePlanItem[] = plan.map((ref) => ({
			source: indexById.get(ref.docId) ?? 0,
			page: ref.page,
			rotate: ref.rotate,
		}))

		setBusy(true)
		progressPanel.classList.remove("is-indeterminate")
		renderProgress(0, "Starting…")
		try {
			const { files, notes } = await runPagesWithWorker(sources, items, outputs, renderProgress)
			showResult(files, notes)
		} catch (error) {
			showError(
				error instanceof Error && error.message ? error.message : "That job failed unexpectedly.",
				"Nothing was uploaded. Your original files are untouched on disk.",
			)
		} finally {
			setBusy(false)
			progressPanel.hidden = true
		}
	}

	/* -------------------------------- events ------------------------------- */

	input.addEventListener("change", () => {
		void acceptFiles(input.files)
		input.value = ""
	})

	drop.addEventListener("dragenter", (event) => {
		event.preventDefault()
		drop.classList.add("is-dragging")
	})

	drop.addEventListener("dragover", (event) => {
		event.preventDefault()
		drop.classList.add("is-dragging")
	})

	drop.addEventListener("dragleave", (event) => {
		if (!drop.contains(event.relatedTarget as Node | null)) drop.classList.remove("is-dragging")
	})

	drop.addEventListener("drop", (event) => {
		event.preventDefault()
		drop.classList.remove("is-dragging")
		void acceptFiles(event.dataTransfer?.files)
	})

	rangesInput.addEventListener("input", () => {
		if (!busy) runButton.disabled = !canRun()
	})

	eachButton.addEventListener("click", () => {
		if (plan.length === 0) return
		rangesInput.value = plan.map((_, index) => String(index + 1)).join(", ")
		runButton.disabled = !canRun()
	})

	runButton.addEventListener("click", () => void run())
	restartButton.addEventListener("click", reset)

	titleEl.textContent = COPY[tool].title
	introEl.textContent = COPY[tool].intro
	hintEl.textContent = COPY[tool].hint
	splitBlock.hidden = tool !== "split"
	input.multiple = tool === "merge"

	render()
}
