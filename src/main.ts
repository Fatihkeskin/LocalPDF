import "./styles.css"
import { initCompressTool } from "./compress-tool"
import { initCleanTool } from "./metadata-tool"
import { initPagesTool, type PagesTool } from "./pages-tool"

/**
 * Each tool has its own URL (/compress-pdf/, /merge-pdf/, …), so the page tells
 * the app which one to mount instead of switching tools in place.
 */

const pageTools: PagesTool[] = ["organize", "merge", "split"]
const tool = document.body.dataset.tool

if (tool === "compress") {
	initCompressTool()
} else if (tool === "clean") {
	initCleanTool()
} else if (tool && pageTools.includes(tool as PagesTool)) {
	initPagesTool()
}
