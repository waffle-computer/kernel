/// <reference lib="webworker" />
/** The Worker of the browser runners: the kernel's own, and what only tests ask of it. */
// First the Worker as it ships, with what it does for its page at the start. Only who hears the messages is another one below.
import "../../packages/waffle/kernel/worker/worker.ts"
import { countsOf } from "../../packages/waffle/tests/kernel/audit/counts.ts"
import { DASH, type Launch, type Result, sh } from "./driver.ts"
import { bind } from "../../packages/waffle/kernel/worker/join.ts"
import { workerWith } from "../../packages/waffle/kernel/worker/receive.ts"
import type { ToWorker } from "../../packages/waffle/kernel/worker/messages.ts"
import { CASES } from "../../packages/waffle/tests/kernel/cases/shell-cases.ts"
import { shInBytes } from "../../packages/waffle/tests/kernel/foreign/in-bytes.ts"
import { passedOver } from "../../packages/waffle/tests/kernel/worker/passed-over.ts"
import { delayOps } from "../isolation/delay-ops.ts"
import { abuse, grow, interrupt, neighbour } from "./abuse-ops.ts"
import { arm, disarm } from "./core/checked.ts"
import type { Mishap } from "./core/mishap.ts"
import { brokenCall } from "./broken-call.ts"
import { type Ahead, firstLine } from "./first-line.ts"
import { idleShells, prompts } from "./prompt.ts"
import { resetCost } from "./reset-cost.ts"
import { timeline } from "./timeline.ts"
import { auditNow } from "../../packages/waffle/tests/kernel/audit/kernel.ts"
import { auditFiles } from "../../packages/waffle/tests/kernel/audit/files.ts"
import { comparisonFiles } from "../../packages/waffle/tests/kernel/in-typescript.ts"
import { BLOCK } from "../../packages/waffle/kernel/abi/calls.ts"
import type { RustCore } from "../../packages/waffle/kernel/core.ts"
import { Making, type Order, partsOf } from "../../packages/waffle/kernel/core/making.ts"
import { makePart } from "../../packages/waffle/kernel/core/making-in-rust.ts"
import { Answer } from "../../packages/waffle/kernel/core/shared-numbers.ts"
import { HOME } from "../../packages/waffle/kernel/tables/layout.ts"
import { Head, LoadField, LoadState } from "../../packages/waffle/kernel/tables/store.ts"

const { ops, receive, running, serve } = workerWith(bind)
export { ops, running }

/** What a test adds to the options of the programs' host: this Worker fails with that text while it starts. */
interface Failing {
  readonly failing?: string
}
globalThis.onmessage = (event: MessageEvent<ToWorker>) => {
  const { failing } = "setup" in event.data ? (event.data.setup.options as Failing) : {}
  if (failing) throw new Error(failing)
  const { data } = event
  if ("op" in data && data.op === "stream") return serve(data.id, stream.bind(null, data.id), data.args)
  return receive(event)
}

/** The script that is running, for a hang report. */
let now = ""
export interface LoopTime {
  /** Milliseconds per command, one per batch, with the empty loop taken off. */
  readonly batches: readonly number[]
}

/** `ask_disk_alone` answers this for a question of its own, which stays in the row until `is_brought_alone` takes the answer. */
const OWN_QUESTION = 0n
/** Where this Worker asks the disk Worker for itself. */
export const ownRequest = (): number => Head.LOADS + running().files.lock.owner * LoadField.WORDS
/**
 * The Worker makes one order for the page. It uses its own disk request row, never that of a program. `look` comes right before
 * each look at the answer in that row.
 */
export function make(core: RustCore, order: Order, look = (): void => {}): Promise<number> {
  const { files } = running()
  const [part] = partsOf([order])
  if (!part) throw new Error(`no order for ${order.path}`)
  const caller = core.caller(HOME)
  const ask = core.kernel.ask_disk_alone
  if (typeof ask !== "function") throw new Error("no disk requests for the Worker")
  const row = ownRequest()
  let asked = 0
  let waiting: bigint | undefined
  return files.patient(() => {
    if (waiting !== undefined) {
      look()
      const ready = core.withoutLock("is_brought_alone", caller, waiting)
      if (ready === undefined) throw new Error("missing disk reply")
      if (ready <= 0) return ready || BLOCK
      waiting = undefined
    }
    const { answer } = makePart(core, part)
    if (answer === Answer.NOT_HERE) throw new Error(`unsupported order for ${order.path}`)
    if (answer !== Answer.NEEDS) return answer
    const ticket: unknown = ask(caller, asked++)
    if (typeof ticket !== "bigint") throw new Error("invalid disk request")
    if (ticket < 0n) return Number(ticket)
    if (ticket === OWN_QUESTION && Atomics.load(files.w, row + LoadField.STATE) === LoadState.NONE)
      throw new Error("the disk request is not in the row of this Worker")
    waiting = ticket
    return BLOCK
  })
}
const ROOT_USER = 0
const FILE_MODE = 0o644
/** So many bytes find room in one order beside any path. A program writes more than that. */
const SHORT_BYTES = 2048
async function mustMake(core: RustCore, order: Order): Promise<void> {
  const errno = await make(core, order)
  if (errno !== 0) throw new Error(`${order.path}: ${errno}`)
}
/** A file with these bytes, and all directories above it. One that is there gets them, and keeps its mode. */
async function put(path: string, given: ArrayLike<number>, mode = FILE_MODE): Promise<void> {
  const { host, files } = running()
  const { core } = host
  const bytes = Uint8Array.from(given)
  if (!core) return comparisonFiles(files).put(path, bytes, mode)
  const isShort = bytes.length <= SHORT_BYTES
  const first = isShort ? bytes : bytes.subarray(0, 0)
  await mustMake(core, { kind: Making.DIRECTORY, path: path.slice(0, path.lastIndexOf("/")) || "/" })
  await mustMake(core, { kind: Making.TEXT, path, mode, bytes: first, replaces: true })
  if (isShort) return
  const argv = [DASH, "-c", 'cat >"$1" && wc -c <"$1"', DASH, path]
  const { status, out, err } = await sh(host, "", { argv, cwd: "/", user: ROOT_USER, stdin: bytes })
  if (status !== 0 || Number(out) !== bytes.length) throw new Error(`${path}: ${status}, ${out.trim()} of ${bytes.length} bytes, ${err}`)
}

const diagnostics = (): string => String(running().diagnostics)
async function stream(id: number, script: string) {
  const text = new TextDecoder()
  const { status, err } = await sh(running().host, script, {
    atOnce: true,
    stdout: (bytes) => postMessage({ id, text: text.decode(bytes, { stream: true }) }),
  })
  return { status, err: err + diagnostics() }
}

Object.assign(ops, {
  sh: (script: string, more?: Partial<Launch>) => sh(running().host, script, more),
  put,
  counters: () => ({ ...running().host.counters }),
  counts: () => countsOf(running().kernel),
  audit() {
    const { kernel, files } = running()
    return auditNow(kernel).concat(auditFiles(kernel, files))
  },
  diagnostics,
  memories: () => running().host.slots.counts,
  /** Run scripts and compare what they print. Without any, the usual ones. */
  async check(scripts: typeof CASES = CASES) {
    const bad: { script: string; got: Result; out: string }[] = []
    for (const [script, out, status = 0] of scripts) {
      now = script
      const got = await sh(running().host, script)
      if (got.out !== out || got.status !== status) bad.push({ script, got, out })
    }
    now = ""
    return { total: scripts.length, bad, diagnostics: diagnostics() }
  },
  /** The time of a command in a shell loop. The shell's own loop is measured and taken off. */
  async loop(command: string, count: number, batches: number): Promise<LoopTime> {
    const script = (body: string): string => `i=0; while [ $i -lt ${count} ]; do ${body}; i=$((i+1)); done; echo $i`
    const times: number[] = []
    for (let batch = 0; batch < batches; batch++) {
      const empty = await sh(running().host, script(":"))
      const full = await sh(running().host, script(`${command} >/dev/null`))
      if (full.out !== `${count}\n` || full.err) throw new Error(`wrong output: ${JSON.stringify(full)}`)
      times.push((full.ms - empty.ms) / count)
    }
    return { batches: times }
  },
  shInBytes: (script: string) => shInBytes(running().host, script),
  passedOver: (script: string, perTurn: number) => passedOver(running().host, script, perTurn),
  idleShells: (count: number) => idleShells(running().host, count),
  prompts: (line: string, count: number, restMs: number) => prompts(running().host, line, count, restMs),
  firstLine: (line: string, ahead: Ahead) => firstLine(running().host, line, ahead),
  timeline: (command: string) => timeline(running().host, command),
  abuse: () => abuse(running().host),
  brokenCall: () => brokenCall(running().host),
  interrupt: (argv: readonly string[], restMs: number) => interrupt(running().host, argv, restMs),
  neighbour: (guest: string, runs: number) => neighbour(running().host, guest, runs),
  grow: (mib: number) => grow(running().host, mib),
  describe: () => `${now}\n${running().host.describe()}${diagnostics()}`,
  /** Make garbage, so that the engine collects it and may drop code that nobody uses. */
  async churn(mib: number) {
    let kept: number[][] = []
    for (let i = 0; i < mib * 8; i++) {
      kept.push(Array.from({ length: 16_384 }, (_, at) => at))
      if (kept.length > 256) kept = []
      if (i % 64 === 0) await new Promise((resolve) => setTimeout(resolve, 0))
    }
  },
  resetCost: (name: string, batches: number) => resetCost(running().host, name, batches),
  ...delayOps(() => running().host),
  /** A mishap within the next `steps` stores of the calls in `core/`, with the option `stepped`. */
  arm: async (steps: number, mishap: Mishap) => arm(running().kernel.words, running().kernel.worker, steps, mishap),
  disarm: async () => disarm(),
})
