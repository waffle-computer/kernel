/// <reference lib="webworker" />
/** A Worker that runs programs, with nothing in it that only tests need. */
import { SharedStore, Files, Condemned, Kernel, HOME, type KernelLayout } from "../core.ts"
import { DASH, ENV, run } from "./driver.ts"
import type { Spread } from "./options.ts"
import { installNow, SystemImage } from "../late/system-image.ts"
import { addFeatures } from "../features.ts"
import { holdLock, isTaken } from "../../store/disk/web-locks.ts"
import { StartHost } from "./start-host.ts"
import { addMarks, mark, type Mark, marks } from "./marks.ts"
import { takePageClock } from "./page-clock.ts"
import { imageOf, type PackedProgram } from "./programs.ts"

mark("worker: script runs")
/** Programs run as the ordinary user, who can write here and not in `/`. */
const WORK = "/work"

export interface WorkerSetup {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  readonly programs: readonly PackedProgram[]
  /** Where the programs are. */
  readonly base: string
  readonly number: number
  /** Web Locks: one that the page has, and one for this Worker to hold as long as it lives, so that whoever ends it can tell when it is gone. */
  readonly pageLock: string
  readonly lockName: string
  readonly spread: Spread
  /** Compare every kept instance with a new one, for tests. */
  readonly checked?: boolean
  /** Programs that the page compiles and sends. */
  readonly expected: readonly number[]
  /** Says when the files are there. Without it, the files are only in memory and this Worker makes them, or they are there. */
  readonly files: MessagePort | "make" | "there"
}
export interface Command {
  readonly id: number
  readonly args: readonly string[]
  readonly cwd?: string
}
/** Something that an entry of its own can do, see `ops`. */
export interface Request {
  readonly id: number
  readonly op: string
  readonly plan: unknown
}
export interface Warmth {
  /** Programs to fetch and compile. */
  readonly programs: readonly string[]
  /** A script to run this often without showing anything. */
  readonly script?: string
  readonly times?: number
}
export type ToWorker =
  | { readonly setup: WorkerSetup }
  | { readonly module: WebAssembly.Module; readonly program: number }
  | Command
  | Request
  | { readonly warm: Warmth }
  | { readonly put: readonly { path: string; bytes: Uint8Array }[] }
export type FromWorker =
  /** One that was started later can take programs. */
  | { readonly ready: true }
  | { readonly warmed: number }
  | { readonly stored: true }
  | { readonly id: number; readonly text: string }
  | { readonly id: number; readonly value: unknown; readonly marks: readonly Mark[] }
  | {
      readonly id: number
      readonly status: number
      readonly err: string
      readonly marks: readonly Mark[]
    }
  | { readonly id: number; readonly error: string }

const post = (message: FromWorker): void => postMessage(message)
let diagnostics = ""
let host: StartHost
let files: Files
let open!: () => void
/** Settled when programs can run. */
const opened = new Promise<void>((resolve) => (open = resolve))

/** What to do with a program that the page has compiled. */
const arriving = new Map<number, (module: WebAssembly.Module) => void>()

async function start({
  memory,
  at,
  programs,
  base,
  number,
  pageLock,
  lockName,
  spread,
  checked,
  expected,
  files: from,
}: WorkerSetup): Promise<void> {
  mark("worker: got its setup")
  const locks = Promise.all([
    isTaken(navigator.locks, pageLock),
    holdLock(navigator.locks, lockName),
  ])
  takePageClock((question) => postMessage(question))
  const there =
    typeof from === "string"
      ? undefined
      : new Promise<void>((resolve) => {
          from.onmessage = ({ data }: MessageEvent<Mark[]>) => {
            addMarks(data)
            resolve()
          }
        })
  if (from === "make") {
    SharedStore.format(memory, at, false)
    installNow(new Files(memory, at, number + 1), new SystemImage(imageOf(programs)))
    mark("worker: made the files")
  }
  const [[seesPage]] = await Promise.all([locks, there])
  if (!seesPage) throw new Error("this page has to be loaded again")
  mark("worker: files are there")
  files = new Files(memory, at, number + 1)
  addFeatures()
  host = new StartHost(new Kernel(memory, at, number), files, programs, (file) => base + file, {
    spread,
    checked,
    diagnostic: (text) => void (diagnostics += text),
  })
  for (const id of expected) arriving.set(id, host.expect(id))
  host.open()
  mark("worker: kernel is up")
  open()
  if (number !== HOME) post({ ready: true })
}

async function command({ id, args, cwd = WORK }: Command): Promise<void> {
  try {
    await opened
    const text = new TextDecoder()
    let err = ""
    mark(`command ${id}: begins`)
    const { code, signal } = await run(host, {
      argv: [DASH].concat(args),
      env: ENV,
      cwd,
      stdout: (bytes) => post({ id, text: text.decode(bytes, { stream: true }) }),
      stderr: (bytes) => void (err += new TextDecoder().decode(bytes)),
    })
    mark(`command ${id}: ended`)
    post({
      id,
      status: signal ? 128 + signal : code,
      err: err + diagnostics + host.slots.counts.wrong.join("\n"),
      marks: marks.splice(0),
    })
  } catch (error) {
    post({ id, error: `${String(error)}\n${(error as Error).stack ?? ""}\n${diagnostics}` })
  }
}
export const ops: Record<string, (host: StartHost, plan: never) => Promise<unknown>> = {}
async function serve({ id, op, plan }: Request): Promise<void> {
  try {
    await opened
    const value = await ops[op]!(host, plan as never)
    post({ id, value, marks: marks.splice(0) })
  } catch (error) {
    post({ id, error: `${String(error)}\n${(error as Error).stack ?? ""}\n${diagnostics}` })
  }
}
async function warm({ programs, script, times = 1 }: Warmth): Promise<void> {
  await opened
  const started = performance.now()
  await Promise.all(programs.map((name) => host.preload(name)))
  const nothing = (): void => {}
  for (let i = 0; script && i < times; i++)
    await run(host, { argv: [DASH, "-c", script], env: ENV, stdout: nothing, stderr: nothing })
  post({ warmed: performance.now() - started })
}

onmessage = async ({ data }: MessageEvent<ToWorker>) => {
  if ("setup" in data) return start(data.setup)
  if ("args" in data) return command(data)
  if ("op" in data) return serve(data)
  if ("warm" in data) return warm(data.warm)
  await opened
  if ("module" in data) return arriving.get(data.program)!(data.module)
  for (const { path, bytes } of data.put) await files.put(path, bytes)
  post({ stored: true })
}
// The page hears of errors but not of these, and would wait for ever for a Worker that failed while it started.
addEventListener("unhandledrejection", (event) => {
  event.preventDefault()
  const { reason } = event as PromiseRejectionEvent
  // The page marked this Worker, so it touches nothing any more. Its end follows.
  if (!(reason instanceof Condemned)) reportError(reason)
})
