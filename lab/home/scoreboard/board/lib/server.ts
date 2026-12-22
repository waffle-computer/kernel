import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { gzipSync } from "node:zlib"
import { ensureUnkernelDistro, ensureV86Images, ensureWaffleProgramsCache, HARNESS_ROOT } from "../../lib/programs.ts"
import { buildBrowserBundle, resolveWafflePackageRoot } from "../../lib/waffle-bundle.ts"
import { type BoardInputs, buildInputs, GEN_AWK, GUEST_SCRIPT, PYTHON_SCRIPT } from "./cases.ts"

const ISOLATION = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
}
const WORKERS = [
  "browser/fs-worker.ts",
  "browser/opfs-io-worker.ts",
  "browser/preview1-worker.ts",
  "browser/notification-worker.ts",
  "browser/process-owner-worker.ts",
]
const MIME: Readonly<Record<string, string>> = {
  js: "text/javascript", mjs: "text/javascript", ts: "text/javascript", wasm: "application/wasm", json: "application/json", html: "text/html",
}

export interface ServedRecord {
  readonly path: string
  readonly range?: string
  readonly rawBytes: number
}
export interface PageMessage {
  readonly run: string
  readonly target: string
  readonly [key: string]: unknown
}

interface Asset {
  readonly body: Uint8Array<ArrayBuffer>
  readonly type: string
}

const typeOf = (path: string): string => MIME[path.slice(path.lastIndexOf(".") + 1)] ?? "application/octet-stream"
const fixed = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => bytes as Uint8Array<ArrayBuffer>

async function bundlePage(entry: string): Promise<Uint8Array<ArrayBuffer>> {
  const built = await Bun.build({ entrypoints: [entry], target: "browser", format: "esm", minify: true })
  if (!built.success) throw new AggregateError(built.logs, `bundle ${entry}`)
  return new Uint8Array(await built.outputs[0]!.arrayBuffer())
}

export async function buildRemoteScript(): Promise<string> {
  const entry = resolve(import.meta.dir, "../page/remote.ts")
  const built = await Bun.build({ entrypoints: [entry], target: "browser", format: "iife", minify: true })
  if (!built.success) throw new AggregateError(built.logs, "bundle remote")
  return built.outputs[0]!.text()
}

export async function collectAssets(waffleCheckout: string | undefined, commit: string, inputs: BoardInputs): Promise<Map<string, Asset>> {
  const assets = new Map<string, Asset>()
  const add = (path: string, body: Uint8Array): void => void assets.set(path, { body: fixed(body), type: typeOf(path) })
  const text = new TextEncoder()
  const page = resolve(import.meta.dir, "../page")
  for (const name of ["unkernel", "v86", "browserpod", "webcontainers"]) {
    add(`/js/${name}.js`, await bundlePage(join(page, `adapters/${name}.ts`)))
  }
  add("/js/local.js", await bundlePage(join(page, "local.ts")))

  add("/js/home.js", await bundlePage(join(page, "adapters/home.ts")))
  add("/home-worker.js", await bundlePage(resolve(import.meta.dir, "../../../worker.ts")))
  add("/wafflify.wasm", new Uint8Array(await readFile(resolve(import.meta.dir, "../../../../../packages/waffle/dist/interrupt/wafflify.wasm"))))
  add("/guest.wasm", new Uint8Array(await readFile(process.env.GUEST ?? "/work/tmp/wh/guests/guest.wasm")))
  const cached = await ensureWaffleProgramsCache()
  add("/programs/manifest.json", text.encode(JSON.stringify({ programs: cached.programs.map(({ id, path, aliases }) => ({ id, path, aliases })) })))
  for (const p of cached.programs) add(`/programs/${p.id}.wasm`, new Uint8Array(await readFile(p.localPath)))

  if (waffleCheckout) await addWaffle(add, waffleCheckout, commit)

  add("/inputs/b.sh", text.encode(GUEST_SCRIPT))
  add("/inputs/gen.awk", text.encode(GEN_AWK))
  add("/inputs/bench.py", text.encode(PYTHON_SCRIPT))
  add("/inputs/data4m", inputs.data4m)
  add("/inputs/lines20k", inputs.lines20k)
  const decoder = new TextDecoder()
  add("/inputs/tree.json", text.encode(JSON.stringify(inputs.tree.map((f) => ({ rel: f.rel, text: decoder.decode(f.bytes) })))))
  return assets
}

async function addWaffle(add: (path: string, body: Uint8Array) => void, checkout: string, commit: string): Promise<void> {
  const page = resolve(import.meta.dir, "../page")
  const packageRoot = resolveWafflePackageRoot(checkout)
  add("/js/waffle.js", await buildBrowserBundle(join(page, "adapters/waffle.ts"), packageRoot))
  for (const rel of WORKERS) {
    const body = await buildBrowserBundle(join(packageRoot, rel), packageRoot)
    add(`/${rel}`, body)
    add(`/${rel.split("/").at(-1)}`, body)
  }
  // Since kernel 94b53870 the page loads Wafflify at its first fork, from beside its own bundle. Without it, forks fail.
  add("/js/wafflify.wasm", new Uint8Array(await readFile(join(packageRoot, "interrupt/wafflify.wasm"))))
  const manifest = await ensureWaffleProgramsCache()
  const programs = manifest.programs.map((p) => ({
    id: p.id, path: p.path, aliases: p.aliases, url: `/waffle/${p.wasmFile}`, prepared: p.prepared,
  }))
  add("/waffle/config.json", new TextEncoder().encode(JSON.stringify({ programs, tag: manifest.tag, commit })))
  for (const p of manifest.programs) add(`/waffle/${p.wasmFile}`, new Uint8Array(await readFile(p.localPath)))
  add("/waffle/python-stdlib.tgz", new Uint8Array(await readFile(manifest.pythonStdlib.localPath)))
}

export interface BoardServer {
  readonly url: string
  readonly served: ServedRecord[]
  resetServed(): void
  /** Resolves with the next message of that kind for the run. */
  wait(kind: "booted" | "result", run: string, timeoutMs: number): Promise<PageMessage>
  lastProgress(run: string): string | undefined
  release(run: string): void
  gzipBytes(record: ServedRecord): number
  stop(): Promise<void>
}

export function checkoutCommit(checkout: string): string {
  return Bun.spawnSync(["git", "-C", checkout, "rev-parse", "HEAD"]).stdout.toString().trim()
}

/** Everything the server hosts that already is a file on this machine. */
export async function collectFiles(): Promise<Map<string, string>> {
  const alpine = await ensureUnkernelDistro()
  const v86 = await ensureV86Images()
  const files = new Map<string, string>([
    ["/alpine.erofs", alpine],
    ["/v86/buildroot.bin", v86.buildrootPath],
    ["/v86/seabios.bin", v86.seabiosPath],
    ["/v86/vgabios.bin", v86.vgabiosPath],
    ["/v86/libv86.mjs", join(HARNESS_ROOT, "node_modules/v86/build/libv86.mjs")],
    ["/v86/v86.wasm", join(HARNESS_ROOT, "node_modules/v86/build/v86.wasm")],
  ])
  const unkernelDir = join(HARNESS_ROOT, "node_modules/unkernel/dist")
  for (const rel of new Bun.Glob("**/*").scanSync(unkernelDir)) files.set(`/unkernel/${rel}`, join(unkernelDir, rel))
  const apks = join(HARNESS_ROOT, ".cache/unkernel/apks")
  for (const rel of new Bun.Glob("*.apk").scanSync(apks)) files.set(`/unkernel-apks/${rel}`, join(apks, rel))
  return files
}

export type ServerSource = { readonly site: string } | { readonly checkout: string | undefined; readonly commit: string }

function siteFiles(site: string): Map<string, string> {
  const root = join(site, "root")
  return new Map(Array.from(new Bun.Glob("**/*").scanSync(root), (rel) => [`/${rel}`, join(root, rel)]))
}

export type ServerHook = (url: URL) => Promise<Response | undefined>

export async function startBoardServer(source: ServerSource, port = 0, hook?: ServerHook): Promise<BoardServer> {
  const prebuilt = "site" in source
  const assets = prebuilt ? new Map<string, Asset>() : await collectAssets(source.checkout, source.commit, buildInputs())
  const files = prebuilt ? siteFiles(source.site) : await collectFiles()
  const served: ServedRecord[] = []
  const waiters = new Map<string, (message: PageMessage) => void>()
  const inbox = new Map<string, PageMessage>()
  const holds = new Map<string, () => void>()
  const released = new Set<string>()
  const progress = new Map<string, string>()
  const gzipCache = new Map<string, number>()

  const fileOf = (path: string): string | undefined => files.get(path)
  const deliver = (kind: string, message: PageMessage): void => {
    const key = `${kind}:${message.run}`
    const waiter = waiters.get(key)
    if (!waiter) return void inbox.set(key, message)
    waiters.delete(key)
    waiter(message)
  }
  const immutable = { ...ISOLATION, "Cache-Control": "public, max-age=31536000, immutable" }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const path = url.pathname
      if (req.method === "POST") {
        const message = (await req.json()) as PageMessage
        if (path === "/progress") progress.set(message.run, String(message.note))
        else deliver(path.slice(1), message)
        return new Response("ok", { headers: { ...ISOLATION, "Cache-Control": "no-store" } })
      }
      const hooked = await hook?.(url)
      if (hooked) return hooked
      if (path === "/unkernel-apks/") {
        const names = Array.from(files.keys()).filter((name) => name.startsWith(path))
        return Response.json(names, { headers: ISOLATION })
      }
      if (path === "/hold") {
        const run = url.searchParams.get("run") ?? ""
        if (!released.has(run)) await new Promise<void>((done) => holds.set(run, done))
        return new Response("go", { headers: { ...ISOLATION, "Cache-Control": "no-store" } })
      }
      if (path.startsWith("/t/")) {
        const html = `<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content="width=device-width"><link rel=icon href="data:,"><title>${path.split("/")[2]} scoreboard</title><p id=status>starting</p><script type=module src=/js/local.js></script></html>`
        served.push({ path: "/t/", rawBytes: html.length })
        return new Response(html, { headers: { ...ISOLATION, "Content-Type": "text/html", "Cache-Control": "no-cache" } })
      }
      const asset = assets.get(path)
      if (asset) {
        served.push({ path, rawBytes: asset.body.byteLength })
        return new Response(asset.body, { headers: { ...immutable, "Content-Type": asset.type } })
      }
      const file = fileOf(path)
      if (!file) return new Response("Not found", { status: 404, headers: ISOLATION })
      const body = Bun.file(file)
      const headers = { ...immutable, "Content-Type": typeOf(file), "Accept-Ranges": "bytes" }
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "")
      if (!range) {
        served.push({ path, rawBytes: body.size })
        return new Response(body, { headers })
      }
      const start = Number(range[1])
      const end = range[2] ? Math.min(body.size - 1, Number(range[2])) : body.size - 1
      if (start > end) return new Response("bad range", { status: 416, headers })
      served.push({ path, range: `${start}-${end}`, rawBytes: end - start + 1 })
      return new Response(body.slice(start, end + 1), {
        status: 206,
        headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${body.size}` },
      })
    },
  })

  return {
    url: `http://127.0.0.1:${server.port}`,
    served,
    resetServed: () => void (served.length = 0),
    wait(kind, run, timeoutMs) {
      const key = `${kind}:${run}`
      const early = inbox.get(key)
      if (early) {
        inbox.delete(key)
        return Promise.resolve(early)
      }
      return new Promise((done, fail) => {
        const timer = setTimeout(() => {
          waiters.delete(key)
          fail(new Error(`no ${kind} in ${timeoutMs} ms; last progress: ${progress.get(run) ?? "none"}`))
        }, timeoutMs)
        waiters.set(key, (message) => {
          clearTimeout(timer)
          done(message)
        })
      })
    },
    lastProgress: (run) => progress.get(run),
    release(run) {
      released.add(run)
      holds.get(run)?.()
    },
    gzipBytes(record) {
      const key = `${record.path}#${record.range ?? ""}`
      const known = gzipCache.get(key)
      if (known !== undefined) return known
      const asset = assets.get(record.path)
      const file = fileOf(record.path)
      let body: Uint8Array = asset?.body ?? (file ? new Uint8Array(readFileSync(file)) : new Uint8Array(record.rawBytes))
      if (record.range) {
        const [from, to] = record.range.split("-").map(Number)
        body = body.subarray(from!, to! + 1)
      }
      const size = gzipSync(body, { level: 9 }).byteLength
      gzipCache.set(key, size)
      return size
    },
    stop: () => server.stop(true),
  }
}
