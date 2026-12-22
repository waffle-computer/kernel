/// <reference lib="webworker" />
/** The Worker that answers all lanes. */
import { loadWafflifyCompanion } from "../../../packages/waffle/interrupt/wafflify.ts"
import { versionOf } from "../../combined/core/version.ts"
import { compile, type Synthesize } from "../../combined/compile.ts"
import { join, Refusal, type WorkerSetup } from "../../combined/join.ts"
import type { Compiled } from "../../combined/program.ts"
import { SystemImage } from "../../combined/system-image.ts"
import type { FromWorker } from "../../combined/worker.ts"
import { LaneHost } from "./lane-host.ts"
import type { RunnerInit } from "./runner.ts"

export interface LaneSetup {
  /** How many Workers wait for a program. */
  readonly spare: number
  readonly spins?: number
}
export type ToLaneWorker = { readonly setup: WorkerSetup; readonly lanes: LaneSetup } | { readonly compiled: Compiled } | { readonly shared: unknown }
export type FromLaneWorker = FromWorker | { readonly wanted: number; readonly init: RunnerInit } | { readonly spent: number }

const post = (message: FromLaneWorker, moved: Transferable[] = []): void => postMessage(message, moved)
let host: LaneHost | undefined
const early: ToLaneWorker[] = []

let synthesizer: Promise<Synthesize> | undefined
async function loadSynthesizer(): Promise<Synthesize> {
  const synthesize = await loadWafflifyCompanion(new URL("/wafflify.wasm", location.origin))
  return (source) => synthesize(source).bytes
}

async function start(setup: WorkerSetup, { spare, spins }: LaneSetup): Promise<void> {
  const joined = await join(setup)
  if (joined === Refusal.OtherLocks) return post({ otherLocks: true })
  if (joined === Refusal.Ended) return
  await versionOf(setup.options.five).load?.()
  host = new LaneHost(joined.kernel, joined.files, new SystemImage(setup.image), {
    ...setup.options,
    spare,
    spins,
    compile: async (id, source, checked) => compile(id, source, await (synthesizer ??= loadSynthesizer()), checked),
    share: (compiled) => post({ compiled }),
    diagnostic: (text) => console.error(text),
    onWanted: (wanted, init) => post({ wanted, init }, [init.port]),
    onSpent: (spent) => post({ spent }),
  })
  for (const compiled of setup.known) host.learn(compiled)
  for (const message of early.splice(0)) take(message)
  post({ ready: true })
  await host.open()
}
function take(message: ToLaneWorker): void {
  if ("compiled" in message) host!.learn(message.compiled)
}
onmessage = ({ data }: MessageEvent<ToLaneWorker>) => {
  if ("setup" in data) return void start(data.setup, data.lanes)
  if (host) take(data)
  else early.push(data)
}
// The page hears of errors but not of these, and would wait for ever if this Worker failed while it started.
addEventListener("unhandledrejection", (event) => {
  event.preventDefault()
  reportError((event as PromiseRejectionEvent).reason)
})
