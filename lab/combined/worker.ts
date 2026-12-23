/// <reference lib="webworker" />
/** A Worker that runs programs. */
import { CASES } from "../home/cases.ts"
import { tallyOf } from "../core-rust/checked.ts"
import { firstMarks } from "../core-rust/marks.ts"
import { delayOps } from "../isolation/delay-ops.ts"
import { abuse, grow, interrupt, neighbour } from "./abuse-ops.ts"
import { admission } from "./admission-office.ts"
import { auditFiles } from "./audit.ts"
import { arm, disarm } from "./core/checked.ts"
import type { Mishap } from "./core/mishap.ts"
import { DASH, ENV, type ExitStatus, type Launch, type Result, run, sh } from "./driver.ts"
import type { KnownMemory } from "../threads/shared-images.ts"
import type { Files } from "./files.ts"
import { type HostOptions, Wait } from "./host.ts"
import { join, Refusal, type WorkerSetup } from "./join.ts"
import { Condemned, type Kernel } from "./kernel/kernel.ts"
import { HOME } from "./kernel/layout.ts"
import { DriverHost, ParkHost } from "./park-host.ts"
import { companion, synthesized } from "./companion.ts"
import { compile } from "./compile.ts"
import type { Compiled } from "./program.ts"
import { type Ahead, firstLine } from "./first-line.ts"
import type { Question } from "../late/questions.ts"
import { type MountOptions, Volumes } from "../late/volumes.ts"
import { idleShells, prompts } from "./prompt.ts"
import { resetCost } from "./reset-cost.ts"
import { SuspendHost } from "./suspend-host.ts"
import { SystemImage } from "./system-image.ts"
import { timeline } from "./timeline.ts"

/** From the page. */
export type ToWorker = { readonly setup: WorkerSetup } | { readonly compiled: Compiled } | { readonly shared: KnownMemory } | { readonly id: number; readonly op: string; readonly args: readonly unknown[] }
/** To the page. */
export type FromWorker =
  | { readonly ready: true }
  /** It has other Web Locks than the page, so the page could not see that it lives. It does nothing. */
  | { readonly otherLocks: true }
  | { readonly compiled: Compiled }
  /** A process waits for something that the page has to bring. */
  | { readonly asked: Question }
  | { readonly shared: KnownMemory }
  | { readonly id: number; readonly value?: unknown; readonly error?: string; readonly text?: string }

let host: SuspendHost | DriverHost
let kernel: Kernel
let files: Files
let diagnostics = ""
/** The script that is running, for a hang report. */
let now = ""
const post = (message: FromWorker): void => postMessage(message)

/** Programs that other Workers compiled while this one was starting. */
const early: Compiled[] = []
const earlyMemories: KnownMemory[] = []
/** False when this Worker must not touch the tables. */
async function start(setup: WorkerSetup): Promise<boolean> {
  const { image, number, options, known, memories, wait } = setup
  if (!Object.values(Wait).includes(wait)) throw new Error(`no way to wait: ${wait}`)
  const joined = await join(setup)
  if (joined === Refusal.OtherLocks) post({ otherLocks: true })
  if (typeof joined === "string") return false
  ;({ kernel, files } = joined)
  const all: HostOptions = {
    ...options,
    compile: (id, source, checked, signal) => compile(id, source, { ...admission, outside: options.core !== undefined }, checked, signal),
    companion,
    ...(wait === Wait.PARK && { admit: await admission.admitter() }),
    share: (compiled) => post({ compiled }),
    want: (asked) => post({ asked }),
    shareMemory: (shared) => post({ shared }),
    diagnostic: (text) => {
      diagnostics += text
      console.error(text)
    },
  }
  const programs = new SystemImage(image)
  // The first one starts the programs and runs none itself.
  const Parked = number === HOME ? DriverHost : ParkHost
  host = (wait === Wait.PARK ? new Parked(kernel, files, programs, all, await synthesized()) : new SuspendHost(kernel, files, programs, all)) as typeof host
  for (const compiled of known.concat(early.splice(0))) host.learn(compiled)
  for (const shared of memories.concat(earlyMemories.splice(0))) host.learnMemory(shared)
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
export const running = (): { readonly host: SuspendHost | DriverHost; readonly kernel: Kernel; readonly files: Files } => ({ host, kernel, files })
export const ops = {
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
  firstMarks: (line: string) => firstMarks(host, line),
  timeline: (command: string) => timeline(host, command),
  abuse: () => abuse(host),
  interrupt: (argv: readonly string[], restMs: number) => interrupt(host, argv, restMs),
  neighbour: (guest: string, runs: number) => neighbour(host, guest, runs),
  grow: (mib: number) => grow(host, mib),
  put: async (path: string, bytes: ArrayLike<number>, mode?: number) => files.put(path, Uint8Array.from(bytes), mode),
  /** A file whose contents the page brings when somebody wants them, and then these contents. */
  pend: (path: string, source: Int32Array, size: number, mode?: number) => files.patient(() => files.pend(path, source, size, mode)),
  fillPending: (ino: number, source: Int32Array, bytes: Uint8Array) => files.patient(() => files.fillContents(ino, source, bytes)),
  awaitNames: (path: string) => files.patient(() => files.awaitNames(path)),
  /** Put an empty volume in memory on a directory, and take it away with all that is in it. */
  mount: (path: string, options?: MountOptions) => files.patient(() => new Volumes(files).mount(path, options)),
  unmount: (path: string) => files.patient(() => new Volumes(files).unmount(path)),
  counters: async () => ({ ...host.counters }),
  counts: async () => kernel.counts(),
  /** With the Rust core for tests: how many of its calls needed TypeScript, and for which paths. */
  tally: async () => {
    const tally = tallyOf(host.core)
    return tally && { calls: tally.calls, paths: Array.from(tally.paths) }
  },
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
  ...delayOps(() => host),
  /** A mishap within the next `steps` stores of the calls in `core/`, with the option `stepped`. */
  arm: async (steps: number, mishap: Mishap) => arm(kernel.words, kernel.worker, steps, mishap),
  disarm: async () => disarm(),
  ...delayOps(() => host),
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
    return
  }
  if ("id" in data) return serve(data.id, data.op, data.args)
  if ("shared" in data) return void (host ? host.learnMemory(data.shared) : earlyMemories.push(data.shared))
  if (host) host.learn(data.compiled)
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
