/** Builds the page with this kernel, Ghostty and `bash` as a folder that a server sends as it is. Usage: bun build.ts OUT_DIR */
import { cp, mkdir, rm } from "node:fs/promises"
import { basename, resolve } from "node:path"
import { bundle, PACKED, WAFFLE_OS } from "../site.ts"

const FONT = "jetbrains-mono-latin-wght-normal.woff2"
const [out] = process.argv.slice(2) as [string]
await rm(out, { recursive: true, force: true })
await mkdir(`${out}/assets`, { recursive: true })
const page: string[] = []
for (const [entry, isPage] of [["shell/page.ts", true], ["shell/worker.ts", false], ["shell/disk.ts", false]] as const) {
  for (const { path, bytes } of await bundle(entry)) {
    await Bun.write(`${out}/assets/${path}`, bytes)
    if (isPage) page.push(path)
  }
}
for (const { path, bytes } of await bundle("../combined/admission-worker.ts")) await Bun.write(`${out}/${path}`, bytes)
const ghostty = `${WAFFLE_OS}/node_modules/ghostty-webgpu`
// Its scripts look for them two folders up, and a path ends at the root.
for (const name of ["ghostty-vt.wasm", "bridge.wasm", "canvas-compose.wasm", "canvas-compose-scalar.wasm"]) await cp(`${ghostty}/${name}`, `${out}/${name}`)
await cp(`${WAFFLE_OS}/node_modules/@fontsource-variable/jetbrains-mono/files/${FONT}`, `${out}/assets/${FONT}`)
for (const path of new Bun.Glob("*.wasm").scanSync(PACKED)) await cp(resolve(PACKED, path), `${out}/assets/${basename(path)}`)
const early = ["/assets/bash.wasm", "/ghostty-vt.wasm", "/bridge.wasm"].map((path) => `<link rel="preload" as="fetch" crossorigin href="${path}">`)
await Bun.write(`${out}/index.html`, `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Waffle OS</title>
<link rel="preload" as="font" type="font/woff2" crossorigin href="/assets/${FONT}">
${early.join("\n")}
<script type="module" src="/assets/page.js"></script>
<style>
@font-face { font-family: "JetBrains Mono Variable"; src: url("/assets/${FONT}") format("woff2-variations"); font-weight: 100 800; font-display: swap }
html, body, #terminal { margin: 0; height: 100%; background: #11131a }
</style>
</head>
<body><div id="terminal"></div></body>
</html>
`)
console.log("page scripts", page.join(" "))
