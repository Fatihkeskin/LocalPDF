import { compressPdf, PdfError } from "./lib/compress"
import { cleanPdf, inspectPdf } from "./lib/metadata"
import { renderThumbs, runPagesJob } from "./lib/pages"
import type { WorkerEnvelope, WorkerResponse } from "./lib/types"

type WorkerScope = {
	postMessage(message: WorkerResponse, transfer?: Transferable[]): void
	addEventListener(type: "message", listener: (event: MessageEvent<WorkerEnvelope>) => void): void
}

const scope = self as unknown as WorkerScope

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	return Uint8Array.from(bytes).buffer
}

function describeError(error: unknown): string {
	if (error instanceof PdfError) return error.message
	if (error instanceof RangeError) {
		return "This job is too large for the browser's memory. Try fewer files, a smaller PDF, or close other tabs."
	}
	return "Something went wrong inside the PDF engine. Your files were not uploaded or stored — please try again."
}

scope.addEventListener("message", (event) => {
	const message = event.data
	if (!message || typeof message.id !== "number") return

	const report = (progress: number, stage: string) => {
		scope.postMessage({ id: message.id, type: "progress", progress, stage })
	}

	try {
		switch (message.type) {
			case "compress": {
				const result = compressPdf(new Uint8Array(message.file), message.mode, report)
				const bytes = toArrayBuffer(result.bytes)
				scope.postMessage({ id: message.id, type: "compressed", result: { ...result, bytes } }, [bytes])
				return
			}

			case "thumbs": {
				const { pageCount, thumbs } = renderThumbs(new Uint8Array(message.bytes), message.pages, report)
				scope.postMessage(
					{ id: message.id, type: "thumbs", pageCount, thumbs },
					thumbs.map((thumb) => thumb.png),
				)
				return
			}

			case "pages": {
				const { files, notes } = runPagesJob(message.sources, message.plan, message.outputs, report)
				scope.postMessage(
					{ id: message.id, type: "files", files, notes },
					files.map((file) => file.bytes),
				)
				return
			}

			case "inspect": {
				const inspection = inspectPdf(new Uint8Array(message.bytes))
				scope.postMessage({ id: message.id, type: "inspected", inspection })
				return
			}

			case "clean": {
				const result = cleanPdf(new Uint8Array(message.bytes), message.options, report)
				const bytes = toArrayBuffer(result.bytes)
				scope.postMessage({ id: message.id, type: "cleaned", result: { ...result, bytes } }, [bytes])
				return
			}
		}
	} catch (error) {
		scope.postMessage({ id: message.id, type: "error", message: describeError(error) })
	}
})

// MuPDF's WebAssembly module is evaluated before this line, so the worker is
// only ready for work now. The page waits for this before posting a file,
// because messages sent during module evaluation are dropped.
scope.postMessage({ type: "ready" })
