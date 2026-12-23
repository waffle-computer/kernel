import { createRuntime, type PreparedReceipt, type Runtime } from "@waffle-os/runtime"
import { CaseId } from "../../lib/cases.ts"
import { type GuestAdapter, runOne } from "../suite.ts"
import { inputFiles } from "./inputs.ts"

interface ProgramRow {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
  readonly url: string
  readonly prepared: PreparedReceipt
}
interface WaffleConfig {
  readonly programs: readonly ProgramRow[]
  readonly tag: string
  readonly commit: string
}

const DASH = "/usr/bin/dash"
const DIR = "/work"
const ENV = {
  PATH: "/usr/bin:/bin",
  HOME: "/home/user",
  TERM: "xterm-256color",
  TMPDIR: "/tmp",
  LC_ALL: "C",
  PYTHONPATH: "/Lib:/cross-build/wasm32-wasip1/build/lib.wasi-wasm32-3.15",
}
const decoder = new TextDecoder()

async function bytesOf(url: string): Promise<Uint8Array> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`)
  return new Uint8Array(await res.arrayBuffer())
}

async function present(rt: Runtime, path: string): Promise<boolean> {
  // `stat` resolves with nothing for a missing path.
  return Boolean(await rt.filesystem.stat(path))
}

async function untar(rt: Runtime, tgz: Uint8Array): Promise<void> {
  const stream = new Blob([tgz as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"))
  const tar = new Uint8Array(await new Response(stream).arrayBuffer())
  const text = (from: number, len: number): string => {
    const field = tar.subarray(from, from + len)
    const zero = field.indexOf(0)
    return decoder.decode(zero < 0 ? field : field.subarray(0, zero))
  }
  const dirs = new Set<string>()
  let pax: string | undefined
  for (let at = 0; at + 512 <= tar.length; ) {
    if (tar[at] === 0) break
    const size = Number.parseInt(text(at + 124, 12).trim() || "0", 8)
    const kind = String.fromCharCode(tar[at + 156]!)
    const prefix = text(at + 345, 155)
    const name = pax ?? (prefix ? `${prefix}/${text(at, 100)}` : text(at, 100))
    const data = tar.subarray(at + 512, at + 512 + size)
    at += 512 + Math.ceil(size / 512) * 512
    if (kind === "x") {
      pax = /\d+ path=([^\n]*)\n/.exec(decoder.decode(data))?.[1]
      continue
    }
    pax = undefined
    if (kind !== "0" && kind !== "\0") continue
    const path = `/${name.replace(/^\.?\//, "")}`
    const dir = path.slice(0, path.lastIndexOf("/"))
    if (dir && !dirs.has(dir)) {
      await rt.filesystem.mkdirp(dir)
      dirs.add(dir)
    }
    await rt.filesystem.writeFile(path, data.slice(), { mode: 0o644 })
  }
}

/**
 * The first fork of a page also loads Wafflify and derives the shell's companion module, which no timed case sees.
 * The input check runs sha256sum right after this, so it warms nothing that a case would have found cold.
 */
async function firstCommands(rt: Runtime): Promise<number[]> {
  const times: number[] = []
  for (let i = 0; i < 3; i++) {
    const started = performance.now()
    const res = await rt.run(DASH, ["-c", "sha256sum /dev/null; :"], { env: ENV, deadlineMs: 60_000 })
    times.push(performance.now() - started)
    if (!decoder.decode(res.stdout.bytes).startsWith("e3b0c442")) throw new Error(`first command failed: ${decoder.decode(res.stderr.bytes)}`)
  }
  return times
}

export function createAdapter(query: URLSearchParams): GuestAdapter {
  const storage = query.get("fs") === "memory" ? "memory" : "opfs"
  const meta: Record<string, unknown> = { storage, shell: "dash", cpus: "one Worker per process" }
  let rt: Runtime
  let config: WaffleConfig
  const guest: GuestAdapter = {
    meta,
    async boot() {
      config = await fetch("/waffle/config.json").then((r) => r.json() as Promise<WaffleConfig>)
      const preparedReceipts = config.programs.map((p) => p.prepared)
      rt = createRuntime({
        filesystem: { storage },
        ...(storage === "memory" ? { filesystemBudget: { tmpfsBytes: 256 * 1024 * 1024 } } : {}),
        preparedReceipts,
      })
      const warm = await present(rt, DASH)
      meta.warmFilesystem = warm
      if (!warm) {
        const dash = config.programs.find((p) => p.id === "dash")!
        const [bytes] = await Promise.all([bytesOf(dash.url), rt.filesystem.mkdirp("/usr/bin")])
        await rt.filesystem.writeFile(DASH, bytes, { mode: 0o755 })
      }
      const res = await rt.run(DASH, ["-c", "echo READY"], { env: ENV, deadlineMs: 60_000 })
      const out = decoder.decode(res.stdout.bytes).trim()
      if (out !== "READY") throw new Error(`dash printed ${JSON.stringify(out)} ${JSON.stringify(res.exit)}`)
      Object.assign(meta, { programs: config.tag, commit: config.commit })
    },
    async prepare(note = () => {}) {
      if (await present(rt, `${DIR}/.ready`)) return
      for (const dir of ["/bin", "/usr/bin", "/tmp", "/home/user", `${DIR}/tree`]) await rt.filesystem.mkdirp(dir)
      for (const p of config.programs) {
        note(`program ${p.id}`)
        const bytes = await bytesOf(p.url)
        const paths = new Set([p.path].concat(p.aliases))
        if (p.id === "dash") paths.add("/bin/sh")
        for (const path of paths) {
          await rt.filesystem.mkdirp(path.slice(0, path.lastIndexOf("/")) || "/")
          await rt.filesystem.writeFile(path, bytes, { mode: 0o755 })
        }
      }
      note("input files")
      for (const file of await inputFiles()) {
        const path = `${DIR}/${file.rel}`
        await rt.filesystem.mkdirp(path.slice(0, path.lastIndexOf("/")))
        await rt.filesystem.writeFile(path, file.bytes, { mode: 0o644 })
      }
      note("python library")
      await untar(rt, await bytesOf("/waffle/python-stdlib.tgz"))
      note("first commands")
      meta.firstCommandsMs = await firstCommands(rt)
      note("input check")
      meta.check = (await runOne(guest, CaseId.CHECK)).result
      await rt.filesystem.writeFile(`${DIR}/.ready`, new Uint8Array([49]), { mode: 0o644 })
    },
    async start(caseId, id, onText) {
      let text = ""
      const chunks = new TextDecoder()
      const res = await rt.run(DASH, [`${DIR}/b.sh`, caseId, String(id)], {
        cwd: DIR,
        env: ENV,
        deadlineMs: 300_000,
        stdout: {
          limitBytes: 0,
          onChunk: (bytes) => {
            text += chunks.decode(bytes, { stream: true })
            onText(text)
          },
        },
        stderr: { limitBytes: 4096 },
      })
      if (res.exit?.kind === "exited" && res.exit.code === 0) return
      throw new Error(`dash ended ${JSON.stringify(res.exit)}: ${decoder.decode(res.stderr.bytes)}`)
    },
    async dispose() {
      await rt.dispose()
    },
  }
  return guest
}
