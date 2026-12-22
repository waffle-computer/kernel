/// <reference lib="webworker" />
/** A Worker that runs programs. */
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import type { Layout } from "../files/src/shared/layout.ts"
import { holdLock, isTaken } from "../files/src/shared/web-locks.ts"
import { CASES } from "../home/cases.ts"
import { abuse, grow, interrupt, neighbour } from "./abuse-ops.ts"
import { auditFiles } from "./audit.ts"
import { versionOf } from "./core/version.ts"
import { DASH, ENV, type ExitStatus, type Launch, type Result, run, sh } from "./driver.ts"
import { Files } from "./files.ts"
import { type HostOptions, Wait } from "./host.ts"
import { Condemned, Kernel } from "./kernel/kernel.ts"
import { HOME } from "./kernel/layout.ts"
import { bufferOf } from "./kernel/memory.ts"
import { DriverHost, ParkHost } from "./park-host.ts"
import { companionOf, compile, isPacked, packedOf, type Synthesize } from "./compile.ts"
import type { Compiled } from "./program.ts"
import { type Ahead, firstLine } from "./first-line.ts"
import type { Question } from "../late/questions.ts"
import { type MountOptions, Volumes } from "../late/volumes.ts"
import { idleShells, prompts } from "./prompt.ts"
import { resetCost } from "./reset-cost.ts"
import { SuspendHost } from "./suspend-host.ts"
import { type ImageData, SystemImage } from "./system-image.ts"

export interface WorkerSetup {
  readonly memory: WebAssembly.Memory
  readonly at: Layout
  readonly image: ImageData
  readonly number: number
  readonly lockName: string
  /** Which start of this number it is. The page takes it back when it ends the Worker. */
  readonly birth: number
  /** A Web Lock that the page has. */
  readonly pageLock: string
  readonly options: Partial<HostOptions>
  readonly known: readonly Compiled[]
  readonly wait: Wait
}
/** From the page. */
export type ToWorker = { readonly setup: WorkerSetup } | { readonly compiled: Compiled } | { readonly id: number; readonly op: string; readonly args: readonly unknown[] }
/** To the page. */
export type FromWorker =
  | { readonly ready: true }
  /** It has other Web Locks than the page, so the page could not see that it lives. It does nothing. */
  | { readonly otherLocks: true }
  | { readonly compiled: Compiled }
  /** A process waits for something that the page has to bring. */
  | { readonly wanted: Question }
  | { readonly id: number; readonly value?: unknown; readonly error?: string; readonly text?: string }

let host: SuspendHost | DriverHost
let kernel: Kernel
let files: Files
let diagnostics = ""
/** The script that is running, for a hang report. */
let now = ""
const post = (message: FromWorker): void => postMessage(message)

let synthesizer: Promise<Synthesize> | undefined
async function loadSynthesizer(): Promise<Synthesize> {
  const synthesize = await loadWafflifyCompanion(new URL("/wafflify.wasm", location.origin))
  return (source) => synthesize(source).bytes
}
const synthesized = (): Promise<Synthesize> => (synthesizer ??= loadSynthesizer().catch((error: unknown) => {
  // The next fork asks for it again.
  synthesizer = undefined
  throw error
}))
/** The module for a program's forked processes comes with it, or is made here. */
async function companion(source: Uint8Array<ArrayBuffer>, module: WebAssembly.Module): Promise<WebAssembly.Module> {
  if (isPacked(source)) return WebAssembly.compileStreaming(fetch(`/programs/${packedOf(module).id}.fork.wasm`))
  return WebAssembly.compile(companionOf(source, await synthesized()))
}

/** Programs that other Workers compiled while this one was starting. */
const early: Compiled[] = []
/** False when this Worker must not touch the tables. */
async function start({ memory, at, image, number, lockName, birth, pageLock, options, known, wait }: WorkerSetup): Promise<boolean> {
  // Held for as long as this Worker lives, so that whoever ends it can tell when it is gone.
  const [seesPage] = await Promise.all([isTaken(navigator.locks, pageLock), holdLock(navigator.locks, lockName)])
  if (!seesPage) {
    post({ otherLocks: true })
    return false
  }
  kernel = new Kernel(memory, at, number)
  // It was ended while it started, and its number may belong to another one.
  if (!kernel.isAllowed(birth)) return false
  files = new Files(bufferOf(memory), at, number + 1)
  const all: HostOptions = {
    ...options,
    compile, companion,
    share: (compiled) => post({ compiled }),
    want: (wanted) => post({ wanted }),
    diagnostic: (text) => void (diagnostics += text),
  }
  const programs = new SystemImage(image)
  await versionOf(options.five).load?.()
  // The first one starts the programs and runs none itself.
  const Parked = number === HOME ? DriverHost : ParkHost
  host = (wait === Wait.PARK ? new Parked(kernel, files, programs, all, await synthesized()) : new SuspendHost(kernel, files, programs, all)) as typeof host
  for (const compiled of known.concat(early.splice(0))) host.learn(compiled)
  return true
}

/** Run `dash` with these arguments, and show what it prints as it comes. */
async function stream(id: number, args: readonly string[], cwd: string, env: Readonly<Record<string, string>> = {}): Promise<{ status: number; err: string }> {
  const text = new TextDecoder()
  let err = ""
  const exit = await run(host, {
    argv: [DASH].concat(args), env: { ...ENV, ...env }, cwd, atOnce: true,
    stdout: (bytes) => post({ id, text: text.decode(bytes, { stream: true }) }),
    stderr: (bytes) => void (err += new TextDecoder().decode(bytes)),
  })
  return { status: statusOf(exit), err: err + diagnostics }
}
const statusOf = ({ code, signal }: ExitStatus): number => (signal ? 128 + signal : code)

export interface LoopTime {
  /** Milliseconds per command, one per batch, with the empty loop taken off. */
  readonly batches: readonly number[]
}
const ops = {
  /** `more` can be another shell, directory or environment. */
  sh: (script: string, more?: Partial<Launch>) => sh(host, script, more),
  preload: (names: readonly string[]) => Promise.all(names.map((name) => host.preload(name))),
  /** Run scripts and compare what they print. Without any, the usual ones. */
  async check(scripts: typeof CASES = CASES) {
    const bad: { script: string; got: Result; out: string }[] = []
    for (const [script, out, status = 0] of scripts) {
      now = script
      const got = await sh(host, script)
      if (got.out !== out || got.status !== status) bad.push({ script, got, out })
    }
    now = ""
    return { total: scripts.length, bad, diagnostics }
  },
  /** The time of a command in a shell loop. The shell's own loop is measured and taken off. */
  async loop(command: string, count: number, batches: number): Promise<LoopTime> {
    const script = (body: string): string => `i=0; while [ $i -lt ${count} ]; do ${body}; i=$((i+1)); done; echo $i`
    const times: number[] = []
    for (let batch = 0; batch < batches; batch++) {
      const empty = await sh(host, script(":"))
      const full = await sh(host, script(`${command} >/dev/null`))
      if (full.out !== `${count}\n` || full.err) throw new Error(`wrong output: ${JSON.stringify(full)}`)
      times.push((full.ms - empty.ms) / count)
    }
    return { batches: times }
  },
  idleShells: (count: number) => idleShells(host, count),
  prompts: (line: string, count: number, restMs: number) => prompts(host, line, count, restMs),
  firstLine: (line: string, ahead: Ahead) => firstLine(host, line, ahead),
  abuse: () => abuse(host),
  interrupt: (argv: readonly string[], restMs: number) => interrupt(host, argv, restMs),
  neighbour: (guest: string, runs: number) => neighbour(host, guest, runs),
  grow: (mib: number) => grow(host, mib),
  put: async (path: string, bytes: Uint8Array, mode?: number) => files.put(path, bytes, mode),
  /** A file whose contents the page brings when somebody wants them, and then these contents. */
  pend: async (path: string, id: number, size: number, mode?: number) => files.pend(path, id, size, mode),
  fillPending: async (ino: number, mark: number, bytes: Uint8Array) => files.fillPending(ino, mark, bytes),
  awaitNames: async (path: string) => files.awaitNames(path),
  /** Put an empty volume in memory on a directory, and take it away with all that is in it. */
  mount: async (path: string, options?: MountOptions) => new Volumes(files).mount(path, options),
  unmount: async (path: string) => new Volumes(files).unmount(path),
  counters: async () => ({ ...host.counters }),
  counts: async () => kernel.counts(),
  audit: async () => kernel.auditNow().concat(auditFiles(kernel, files)),
  describe: async () => `${now}\n${host.describe()}${diagnostics}`,
  diagnostics: async () => diagnostics,
  /** Make garbage, so that the engine collects it and may drop code that nobody uses. */
  async churn(mib: number) {
    let kept: number[][] = []
    for (let i = 0; i < mib * 8; i++) {
      kept.push(Array.from({ length: 16_384 }, (_, at) => at))
      if (kept.length > 256) kept = []
      if (i % 64 === 0) await new Promise((resolve) => setTimeout(resolve, 0))
    }
  },
  resetCost: (name: string, batches: number) => resetCost(host, name, batches),
  memories: async () => host.slots.counts,
}
export type WorkerOps = typeof ops

async function serve(id: number, op: string, args: readonly unknown[]): Promise<void> {
  try {
    const value = op === "stream" ? await stream(id, ...(args as [string[], string, Record<string, string>?])) : await (ops[op as keyof WorkerOps] as (...args: unknown[]) => Promise<unknown>)(...args)
    post({ id, value })
  } catch (error) {
    post({ id, error: `${String(error)}\n${(error as Error).stack ?? ""}\n${diagnostics}` })
  }
}
onmessage = async ({ data }: MessageEvent<ToWorker>) => {
  if ("setup" in data) {
    if (!(await start(data.setup))) return
    post({ ready: true })
    // A host whose programs park gives the event loop a turn only when it is idle.
    void host.open()
  } else if (!("compiled" in data)) await serve(data.id, data.op, data.args)
  else if (host) host.learn(data.compiled)
  else early.push(data.compiled)
}
addEventListener("error", (event) => {
  // The page marked this Worker, so it touches nothing any more. Its end follows.
  if ((event as ErrorEvent).error instanceof Condemned) event.preventDefault()
})
// The page hears of errors but not of these, and would wait for ever for a Worker that failed while it started.
addEventListener("unhandledrejection", (event) => {
  event.preventDefault()
  reportError((event as PromiseRejectionEvent).reason)
})
