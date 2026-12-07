import type { Mode } from "./types"

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B"
	if (bytes < 1024) return `${Math.round(bytes)} B`
	const kb = bytes / 1024
	if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`
	const mb = kb / 1024
	if (mb < 10) return `${mb.toFixed(1)} MB`
	return `${Math.round(mb)} MB`
}

export function formatPercent(value: number): string {
	if (value <= 0) return "0%"
	if (value < 1) return "<1%"
	return `${Math.round(value)}%`
}

export function baseName(name: string): string {
	return (
		name
			.replace(/\.pdf$/i, "")
			.replace(/[\\/:*?"<>|]+/g, "-")
			.replace(/\s+/g, " ")
			.trim() || "document"
	)
}

const SUFFIX: Record<Mode, string> = {
	balanced: "compressed",
	small: "small",
	quality: "quality",
}

export function outputFilename(name: string, mode: Mode): string {
	return `${baseName(name)}-${SUFFIX[mode]}.pdf`
}

export function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`
}
