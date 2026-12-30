/// <reference lib="webworker" />
/** The Worker of the browser runners: the kernel's own, and what only tests ask of it. */
// First the Worker as it ships, with what it does for its page at the start. Only who hears the messages is another one below.
import "../../packages/waffle/kernel/worker/worker.ts"
import { countsOf } from "../../packages/waffle/tests/kernel/audit/counts.ts"
import { type Launch, type Result, sh } from "./driver.ts"
import { ops, receive, running, serve } from "../../packages/waffle/kernel/worker/receive.ts"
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
  put: (path: string, bytes: ArrayLike<number>, mode?: number) =>
    running().files.put(path, Uint8Array.from(bytes), mode),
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
