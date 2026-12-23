/** Builds the pages of all systems and serves them. */
import { mkdir, readdir } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { gzipSync } from "node:zlib"
import { buildBrowserBundle } from "../home/scoreboard/lib/waffle-bundle.ts"
import { PROGRAMS, WAFFLIFY } from "../combined/places.ts"
import { gentle, isGentle, RENDERER } from "./shaders.ts"

const HERE = import.meta.dir
const HARNESS = process.env.LAB_HARNESS ?? "/work/reports/waffle-speed/harness-scoreboard"
const RELEASED = `${HARNESS}/.cache/programs/programs-v0.0.43`
/** Its terminal, and how it looks, are used as they are. */
export const WAFFLE_OS = process.env.LAB_OS_CHECKOUT ?? "/work/worktrees/waffle-os/os-start"
const GHOSTTY = `${WAFFLE_OS}/node_modules/ghostty-webgpu`
/** What the kernel's code asks of `process.env`, which a page does not have. */
const DEFINED = { "process.env.LAB_FIVE": JSON.stringify(process.env.LAB_FIVE ?? "") }
export const PACKED = process.env.LAB_PACKED ?? "/work/cache/waffle-redesign/start/packed"
export const MAIN = process.env.MAIN_CHECKOUT ?? "/work/worktrees/waffle/speed-211"
const MAIN_WORKERS = ["fs-worker", "opfs-io-worker", "preview1-worker", "notification-worker", "process-owner-worker"]
const ISOLATED = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin" }
const KEPT = "public, max-age=31536000, immutable"
const TYPES: Readonly<Record<string, string>> = { js: "text/javascript", ts: "text/javascript", mjs: "text/javascript", wasm: "application/wasm", json: "application/json" }
/** Smaller files are not worth compressing. */
const ZIP_FROM = 1000

/** The name of the page that starts each system. */
export const SYSTEMS = ["start", "combined", "main", "unkernel", "browserpod"] as const
export type SystemName = (typeof SYSTEMS)[number]

/** Bundle one entry, with what it imports later in files of their own. */
export async function bundle(entry: string, minify = true): Promise<{ readonly path: string; readonly bytes: Uint8Array<ArrayBuffer> }[]> {
  const built = await Bun.build({
    define: DEFINED, entrypoints: [resolve(HERE, entry)], target: "browser", format: "esm", minify, splitting: true, naming: { entry: "[name].[ext]", chunk: "[name]-[hash].[ext]" },
    plugins: [{ name: "programs", setup: (build) => {
      build.onResolve({ filter: /^packed-programs$/ }, () => ({ path: `${PACKED}/packed.json` }))
      if (isGentle) build.onLoad({ filter: RENDERER }, async ({ path }) => ({ contents: gentle(path, await Bun.file(path).text()), loader: "js" }))
      build.onResolve({ filter: /^waffle-os-appearance$/ }, () => ({ path: `${WAFFLE_OS}/src/terminal/appearance.ts` }))
      build.onResolve({ filter: /^ghostty-webgpu/ }, ({ path }) => ({ path: `${GHOSTTY}/dist/${path.endsWith("/core") ? "core-entry" : "index"}.js` }))
    } }],
  })
  if (!built.success) throw new AggregateError(built.logs, entry)
  return Promise.all(built.outputs.map(async (out) => ({ path: basename(out.path), bytes: new Uint8Array(await out.arrayBuffer()) })))
}

type Asset = Uint8Array<ArrayBuffer> | string
export async function collect(wanted: readonly SystemName[]): Promise<Map<string, Asset>> {
  const assets = new Map<string, Asset>()
  const entry = async (dir: string, path: string): Promise<void> => {
    for (const { path: name, bytes } of await bundle(path)) assets.set(`${dir}${name}`, bytes)
  }
  assets.set("/wafflify.wasm", WAFFLIFY)
  if (wanted.includes("start") || wanted.includes("combined")) await entry("/", "../combined/admission-worker.ts")
  if (wanted.includes("start")) {
    for (const path of ["page/start.ts", "page/check.ts", "page/left.ts", "page/parts.ts", "page/board.ts", "worker.ts", "disk.ts"]) await entry("/start/", path)
    for (const name of await readdir(PACKED)) if (name.endsWith(".wasm")) assets.set(`/start/${name}`, join(PACKED, name))
  }
  if (wanted.includes("combined")) {
    await entry("/combined/", "page/combined.ts")
    for (const path of ["../combined/worker.ts", "../combined/disk-worker.ts"]) await entry("/", path)
    for (const entry of await readdir(PROGRAMS, { withFileTypes: true })) if (entry.isFile()) assets.set(`/programs/${entry.name}`, join(PROGRAMS, entry.name))
  }
  if (wanted.includes("unkernel")) {
    await entry("/unkernel/", "page/unkernel.ts")
    assets.delete("/unkernel/unkernel.js")
    for (const { path, bytes } of await bundle("page/unkernel.ts")) assets.set(`/unkernel/page-${path}`, bytes)
    const dist = `${HARNESS}/node_modules/unkernel/dist`
    for (const path of new Bun.Glob("**/*").scanSync(dist)) assets.set(`/unkernel/${path}`, join(dist, path))
    const [distro] = Array.from(new Bun.Glob("**/*.erofs").scanSync({ cwd: `${HARNESS}/.cache/unkernel`, absolute: true }))
    assets.set("/alpine.erofs", distro!)
  }
  if (wanted.includes("browserpod")) await entry("/browserpod/", "page/browserpod.ts")
  if (wanted.includes("main")) {
    const root = `${MAIN}/packages/waffle`
    assets.set("/main/main.js", (await buildBrowserBundle(`${HERE}/page/main.ts`, root)) as Uint8Array<ArrayBuffer>)
    for (const name of MAIN_WORKERS) assets.set(`/main/${name}.ts`, (await buildBrowserBundle(`${root}/browser/${name}.ts`, root)) as Uint8Array<ArrayBuffer>)
    assets.set("/main/wafflify.wasm", `${root}/interrupt/wafflify.wasm`)
    const { programs } = (await Bun.file(`${RELEASED}/manifest.json`).json()) as { programs: { id: string; wasmFile: string; localPath: string; prepared: unknown }[] }
    assets.set("/waffle/config.json", new TextEncoder().encode(JSON.stringify({ programs: programs.map(({ id, wasmFile, prepared }) => ({ id, url: `/waffle/${wasmFile}`, prepared })) })))
    for (const { wasmFile, localPath } of programs) assets.set(`/waffle/${wasmFile}`, localPath)
  }
  return assets
}

export type Message = Record<string, unknown> & { readonly run: string; readonly error?: string }
export interface Site {
  readonly port: number
  /** What was sent, compressed, since the last look. */
  sent(): { readonly bytes: number; readonly files: readonly string[] }
  wait(kind: "booted" | "result", run: string, limitMs: number): Promise<Message>
  release(run: string): void
  stop(): void
}
/** `zipped` serves files compressed, as over a network. */
export async function serve(assets: ReadonlyMap<string, Asset>, zipped: boolean): Promise<Site> {
  const bytesOf = new Map<string, Uint8Array<ArrayBuffer>>()
  const zips = new Map<string, Uint8Array<ArrayBuffer>>()
  for (const [path, asset] of assets) {
    const bytes = typeof asset === "string" ? new Uint8Array(await Bun.file(asset).arrayBuffer()) : asset
    bytesOf.set(path, bytes)
    if (zipped && bytes.length >= ZIP_FROM) zips.set(path, new Uint8Array(gzipSync(bytes, { level: 9 })))
  }
  /** The main bundle names its Workers beside itself or in `browser/`. */
  const pathOf = (path: string): string => {
    if (bytesOf.has(path)) return path
    const name = basename(path).replace(/\.js$/, ".ts")
    return bytesOf.has(`/main/${name}`) ? `/main/${name}` : path
  }
  const waiting = new Map<string, (message: Message) => void>()
  const early = new Map<string, Message>()
  const holds = new Map<string, () => void>()
  let sent: { path: string; bytes: number }[] = []
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", idleTimeout: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url)
      if (request.method === "POST") {
        const message = (await request.json()) as Message
        const key = `${pathname}:${message.run}`
        const waiter = waiting.get(key)
        if (waiter) waiter(message)
        else early.set(key, message)
        return new Response("ok", { headers: ISOLATED })
      }
      if (pathname === "/hold") {
        await new Promise<void>((resolve) => holds.set(searchParams.get("run")!, resolve))
        return new Response("go", { headers: ISOLATED })
      }
      const system = /^\/t\/(\w+)\/$/.exec(pathname)?.[1]
      if (system) {
        const script = system === "unkernel" ? "/unkernel/page-unkernel.js" : `/${system}/${searchParams.get("page") ?? system}.js`
        const ahead = searchParams.get("ahead") ? AHEAD : ""
        const html = `<!doctype html><html lang=en><meta charset=utf-8><link rel=icon href="data:,"><title>${system}</title>${ahead}<script type=module src=${script}></script>`
        sent.push({ path: pathname, bytes: html.length })
        return new Response(html, { headers: { ...ISOLATED, "Content-Type": "text/html", "Cache-Control": "no-cache" } })
      }
      const path = pathOf(pathname)
      const bytes = bytesOf.get(path)
      if (!bytes) return new Response(`no ${pathname}`, { status: 404, headers: ISOLATED })
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range") ?? "")
      if (range) {
        const from = Number(range[1])
        const part = bytes.subarray(from, range[2] ? Number(range[2]) + 1 : undefined)
        sent.push({ path, bytes: part.length })
        return new Response(part, { status: 206, headers: { ...ISOLATED, "Cache-Control": KEPT, "Content-Type": "application/octet-stream", "Accept-Ranges": "bytes", "Content-Range": `bytes ${from}-${from + part.length - 1}/${bytes.length}` } })
      }
      const zip = zips.get(path)
      sent.push({ path, bytes: (zip ?? bytes).length })
      return new Response(zip ?? bytes, { headers: { ...ISOLATED, "Cache-Control": KEPT, "Accept-Ranges": "bytes", "Content-Type": TYPES[path.slice(path.lastIndexOf(".") + 1)] ?? "application/octet-stream", ...(zip && { "Content-Encoding": "gzip" }) } })
    },
  })
  return {
    port: server.port!,
    sent() {
      const [all, files] = [sent.reduce((sum, { bytes }) => sum + bytes, 0), sent.map(({ path, bytes }) => `${path} ${bytes}`)]
      sent = []
      return { bytes: all, files }
    },
    wait: (kind, run, limitMs) => new Promise((resolve, reject) => {
      const key = `/${kind}:${run}`
      const known = early.get(key)
      if (known) return resolve(known)
      const timer = setTimeout(() => reject(new Error(`no ${kind} after ${limitMs} ms`)), limitMs)
      waiting.set(key, (message) => {
        clearTimeout(timer)
        waiting.delete(key)
        resolve(message)
      })
    }),
    release: (run) => holds.get(run)?.(),
    stop: () => void server.stop(true),
  }
}
/** What a page can name in its HTML, so that the browser fetches it before our script runs. */
const AHEAD = ["worker.js", "disk.js"].map((name) => `<link rel=modulepreload href=/start/${name}>`).concat(`<link rel=preload as=fetch crossorigin href=/start/dash.wasm>`).join("")
export const ready = (dir: string): Promise<unknown> => mkdir(dir, { recursive: true })
