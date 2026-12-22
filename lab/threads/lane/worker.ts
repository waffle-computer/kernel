/// <reference lib="webworker" />
/** The Worker that answers all lanes. */
import { loadWafflifyCompanion } from "../../../packages/waffle/interrupt/wafflify.ts"
import { versionOf } from "../../combined/core/version.ts"
import { compile, type Synthesize } from "../../combined/compile.ts"
import { join, Refusal, type WorkerSetup } from "../../combined/join.ts"
import type { Compiled } from "../../combined/program.ts"
import { SystemImage } from "../../combined/system-image.ts"
import type { FromWorker } from "../../combined/worker.ts"
import { LaneHost, type RunnerSetup } from "./lane-host.ts"

export interface LaneSetup {
  readonly runners: readonly RunnerSetup[]
  readonly spins?: number
}
export type ToLaneWorker = { readonly setup: WorkerSetup; readonly lanes: LaneSetup } | { readonly compiled: Compiled } | { readonly runner: RunnerSetup } | { readonly shared: unknown }
export type FromLaneWorker = FromWorker | { readonly spent: number }

const post = (message: FromLaneWorker): void => postMessage(message)
let host: LaneHost | undefined
const early: ToLaneWorker[] = []

let synthesizer: Promise<Synthesize> | undefined
async function loadSynthesizer(): Promise<Synthesize> {
  const synthesize = await loadWafflifyCompanion(new URL("/wafflify.wasm", location.origin))
  return (source) => synthesize(source).bytes
}

async function start(setup: WorkerSetup, { runners, spins }: LaneSetup): Promise<void> {
  const joined = await join(setup)
  if (joined === Refusal.OtherLocks) return post({ otherLocks: true })
  if (joined === Refusal.Ended) return
  await versionOf(setup.options.five).load?.()
  host = new LaneHost(joined.kernel, joined.files, new SystemImage(setup.image), {
    ...setup.options,
    spins,
    compile: async (id, source, checked) => compile(id, source, await (synthesizer ??= loadSynthesizer()), checked),
    share: (compiled) => post({ compiled }),
    diagnostic: (text) => console.error(text),
    onSpent: (spent) => post({ spent }),
  })
  for (const compiled of setup.known) host.learn(compiled)
  for (const runner of runners) host.add(runner)
  for (const message of early.splice(0)) take(message)
  post({ ready: true })
  await host.open()
}
function take(message: ToLaneWorker): void {
  if ("compiled" in message) host!.learn(message.compiled)
  if ("runner" in message) host!.add(message.runner)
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
