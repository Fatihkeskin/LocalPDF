import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { defineConfig } from "vite"

/**
 * Every tool lives at its own URL so it can be indexed for its own search
 * intent, while its markup is written once in partials/ and inlined here at
 * build time (and by the dev server).
 */
const INCLUDE = /<!--\s*@include\s+([^\s]+)\s*-->/g

function htmlIncludes() {
	return {
		name: "html-includes",
		transformIndexHtml(html: string) {
			return html.replace(INCLUDE, (_match, file: string) =>
				readFileSync(resolve(process.cwd(), file.trim()), "utf8"),
			)
		},
	}
}

const page = (path: string) => resolve(process.cwd(), path)

/**
 * Production serves this policy from public/_headers; the dev server sends the
 * same policy (plus its HMR websocket) so CSP problems show up before deploy.
 */
const CONTENT_SECURITY_POLICY =
	"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
	"img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; " +
	"object-src 'none'; base-uri 'none'; form-action 'none'"

const DEV_CONTENT_SECURITY_POLICY =
	CONTENT_SECURITY_POLICY.replace("connect-src 'self'", "connect-src 'self' ws://localhost:* ws://127.0.0.1:*") +
	"; frame-ancestors 'none'"

export default defineConfig({
	plugins: [htmlIncludes()],
	// Pages live at /compress-pdf/, /merge-pdf/, … so asset URLs must be
	// absolute. Hosting at the domain root is what this build assumes.
	base: "/",
	worker: {
		format: "es",
	},
	server: {
		headers: { "Content-Security-Policy": DEV_CONTENT_SECURITY_POLICY },
	},
	optimizeDeps: {
		// mupdf ships a prebuilt ESM bundle that locates its .wasm next to itself;
		// let Vite serve it as-is instead of pre-bundling it into .vite/deps.
		exclude: ["mupdf"],
	},
	build: {
		target: "esnext",
		rollupOptions: {
			input: {
				home: page("index.html"),
				compress: page("compress-pdf/index.html"),
				merge: page("merge-pdf/index.html"),
				split: page("split-pdf/index.html"),
				organize: page("organize-pdf/index.html"),
				clean: page("clean-pdf/index.html"),
			},
		},
	},
})
