import { compressPdf, PdfError } from "./lib/compress"
import type { WorkerRequest, WorkerResponse } from "./lib/types"

type WorkerScope = {
	postMessage(message: WorkerResponse, transfer?: Transferable[]): void
	addEventListener(type: "message", listener: (event: MessageEvent<WorkerRequest>) => void): void
}

const scope = self as unknown as WorkerScope

scope.addEventListener("message", (event) => {
	const message = event.data
	if (message?.type !== "compress") return

	let lastStage = ""
	let lastProgress = -1
	const report = (progress: number, stage: string) => {
		if (progress === lastProgress && stage === lastStage) return
		lastProgress = progress
		lastStage = stage
		scope.postMessage({ type: "progress", progress, stage })
	}

	try {
		const result = compressPdf(new Uint8Array(message.file), message.mode, report)
		const output = result.bytes
		const bytes = output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength) as ArrayBuffer
		scope.postMessage({ type: "done", result: { ...result, bytes } }, [bytes])
	} catch (error) {
		const messageText =
			error instanceof PdfError
				? error.message
				: error instanceof RangeError
					? "This PDF is too large to process in the browser's memory. Try a smaller file or close other tabs."
					: "Compression failed unexpectedly. Your PDF was not uploaded or stored — please try another file."
		scope.postMessage({ type: "error", message: messageText })
	}
})

// MuPDF's WebAssembly module is evaluated before this line, so the worker is
// only ready for work now. The page waits for this before posting a file,
// because messages sent during module evaluation are dropped.
scope.postMessage({ type: "ready" })
