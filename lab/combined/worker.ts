/// <reference lib="webworker" />
/** A Worker that runs programs. */
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import { checkedOf, type Mishap } from "../core-rust/checked.ts"
import type { Layout } from "../files/src/shared/layout.ts"
import { CASES } from "../home/cases.ts"
import { abuse, grow, interrupt, neighbour } from "./abuse-ops.ts"
import { auditFiles } from "./audit.ts"
import type { Again } from "./core/repeat.ts"
import { versionOf } from "./core/version.ts"
import { DASH, ENV, type ExitStatus, type Result, run, sh } from "./driver.ts"
import { Files } from "./files.ts"
import { type HostOptions, Wait } from "./host.ts"
import { Condemned, Kernel } from "./kernel/kernel.ts"
import { bufferOf } from "./kernel/memory.ts"
import { DriverHost, ParkHost } from "./park-host.ts"
import type { Compiled, Synthesize } from "./program.ts"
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
  readonly options: Partial<HostOptions>
  readonly known: readonly Compiled[]
  readonly wait: Wait
}
/** From the page. */
export type ToWorker = { readonly setup: WorkerSetup } | { readonly compiled: Compiled } | { readonly id: number; readonly op: string; readonly args: readonly unknown[] }
/** To the page. */
export type FromWorker =
  | { readonly ready: true }
  | { readonly compiled: Compiled }
  | { readonly id: number; readonly value?: unknown; readonly error?: string; readonly text?: string }

/** The Worker that the page starts programs through. Without JSPI it runs none itself. */
const HOME = 0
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

/** Programs that other Workers compiled while this one was starting. */
const early: Compiled[] = []
async function start({ memory, at, image, number, lockName, options, known, wait }: WorkerSetup): Promise<void> {
  // Held for as long as this Worker lives, so that whoever ends it can tell when it is gone.
  await new Promise<void>((held) => {
    void navigator.locks.request(lockName, () => new Promise(() => held()))
  })
  kernel = new Kernel(memory, at, number)
  files = new Files(bufferOf(memory), at, number + 1)
  const all: HostOptions = {
    ...options,
    synthesizer: () => (synthesizer ??= loadSynthesizer()),
    share: (compiled) => post({ compiled }),
    diagnostic: (text) => void (diagnostics += text),
  }
  const programs = new SystemImage(image)
  await versionOf(options.five).load?.()
  const Parked = number === HOME ? DriverHost : ParkHost
  host = (wait === Wait.PARK ? new Parked(kernel, files, programs, all, await all.synthesizer()) : new SuspendHost(kernel, files, programs, all)) as typeof host
  for (const compiled of known.concat(early.splice(0))) host.learn(compiled)
}

/** Run `dash` with these arguments, and show what it prints as it comes. */
async function stream(id: number, args: readonly string[], cwd: string): Promise<{ status: number; err: string }> {
  const text = new TextDecoder()
  let err = ""
  const exit = await run(host, {
    argv: [DASH].concat(args), env: ENV, cwd,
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
  sh: (script: string) => sh(host, script),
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
  abuse: () => abuse(host),
  interrupt: (argv: readonly string[], restMs: number) => interrupt(host, argv, restMs),
  neighbour: (guest: string, runs: number) => neighbour(host, guest, runs),
  grow: (mib: number) => grow(host, mib),
  put: async (path: string, bytes: Uint8Array) => files.put(path, bytes),
  counters: async () => ({ ...host.counters }),
  counts: async () => kernel.counts(),
  again: async (again: Again) => host.repeater!.set(again),
  seen: async () => host.repeater!.take(),
  taken: async () => checkedOf(host.calls.core)?.taken.value,
  arm: async (steps: number, mishap: Mishap) => checkedOf(host.calls.core)?.arm(steps, mishap),
  disarm: async () => checkedOf(host.calls.core)?.disarm(),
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
    const value = op === "stream" ? await stream(id, args[0] as string[], args[1] as string) : await (ops[op as keyof WorkerOps] as (...args: unknown[]) => Promise<unknown>)(...args)
    post({ id, value })
  } catch (error) {
    post({ id, error: `${String(error)}\n${(error as Error).stack ?? ""}\n${diagnostics}` })
  }
}
onmessage = async ({ data }: MessageEvent<ToWorker>) => {
  if ("setup" in data) {
    await start(data.setup)
    post({ ready: true })
    // A host whose programs park gives the event loop a turn only when it is idle.
    void host.open()
  } else if (!("compiled" in data)) await serve(data.id, data.op, data.args)
  else if (host) host.learn(data.compiled)
  else early.push(data.compiled)
}
/** The page marked this Worker, so it touches nothing any more. Its end follows. */
const quiet = (event: Event, reason: unknown): void => {
  if (reason instanceof Condemned) event.preventDefault()
}
addEventListener("error", (event) => quiet(event, (event as ErrorEvent).error))
addEventListener("unhandledrejection", (event) => quiet(event, (event as PromiseRejectionEvent).reason))
