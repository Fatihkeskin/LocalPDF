import { defineConfig } from "vite"

export default defineConfig({
	// Relative asset paths so the build works on any static host, at the root or a subfolder.
	base: "./",
	worker: {
		format: "es",
	},
	optimizeDeps: {
		// mupdf ships a prebuilt ESM bundle that locates its .wasm next to itself;
		// let Vite serve it as-is instead of pre-bundling it into .vite/deps.
		exclude: ["mupdf"],
	},
	build: {
		target: "esnext",
	},
})
