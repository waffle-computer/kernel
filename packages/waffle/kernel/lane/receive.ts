/// <reference lib="webworker" />
/** The Worker that answers all lanes. */
import { workerBuffers } from "../shared-memory/delivery/worker.ts"
import { admissionBy } from "../worker/admission/office.ts"
import { companion } from "../worker/companion.ts"
import { compile } from "../worker/compile.ts"
import { LaneCore } from "../core.ts"
import { tellFailures } from "../worker/failures.ts"
import { takeForkFile } from "../worker/fork-files.ts"
import { bind, join, Refusal, type WorkerSetup } from "../worker/start/join.ts"
import { hearAnswer } from "../worker/start/seen.ts"
import { SystemImage } from "../late/system-image.ts"
import { movedWith } from "./handing.ts"
import { LaneHost, type LaneOptions } from "./lane-host.ts"
import type { FromLaneWorker, LaneSetup, ToLaneWorker } from "./messages.ts"

const post = (message: FromLaneWorker, moved: Transferable[] = []): void =>
  postMessage(message, moved)
let host: LaneHost | undefined
const early: ToLaneWorker[] = []

async function start(
  setup: WorkerSetup,
  { spare, awaitsFirst, spins, handing, adapters, module }: LaneSetup,
): Promise<void> {
  const joined = await join(setup, bind)
  if (joined === Refusal.OtherBuild) return post({ otherBuild: true })
  if (typeof joined === "string") return
  const admission = admissionBy(setup.admission)
  const options: LaneOptions = {
    ...setup.options,
    LaneCore,
    spare,
    awaitsFirst,
    spins,
    handing,
    module,
    compile: (id, source, checked, signal) => compile(id, source, admission, checked, signal),
    companion,
    share: (compiled, bytes) => post({ compiled, bytes }),
    shareFile: (compiledFile) => post({ compiledFile }),
    want: (asked) => post({ asked }),
    diagnostic: (text) => console.error(text),
    complain: (problem) => post({ problem }),
    onWanted: (wanted, init) => post({ wanted, init }, movedWith(init)),
    onGiven: (waiting, given) => post({ waiting, given }),
    onStarting: (starting) => post({ starting }),
    onSpent: (spent) => post({ spent }),
    onRefused: (refused) => post({ refused }),
    onUnneeded: (unneeded) => post({ unneeded }),
  }
  try {
    host = new LaneHost(joined, new SystemImage(setup.image), options)
  } catch (error) {
    // The page has the module, and gets another one.
    if (error instanceof WebAssembly.LinkError) return post({ notLinked: error.message })
    throw error
  }
  for (const compiled of setup.known) host.learn(compiled)
  for (const adapter of adapters) host.hearOf(adapter)
  for (const file of setup.knownFiles) host.learnFile(file)
  for (const message of early.splice(0)) take(message)
  post({ ready: true })
  await host.open()
}
function take(message: ToLaneWorker): void {
  if ("home" in message || "forgetPart" in message || "answeredPart" in message)
    return workerBuffers(host!.core).receive(message)
  if ("compiled" in message) host!.learn(message.compiled)
  if ("compiledFile" in message) host!.learnFile(message.compiledFile)
  if ("lost" in message) host!.lose(message)
  if ("adapter" in message) host!.hearOf(message.adapter)
  if ("unused" in message) host!.forget(message.unused)
}
export const receive = ({ data }: MessageEvent<ToLaneWorker>) => {
  if ("setup" in data) return void start(data.setup, data.lanes)
  if ("goAhead" in data) return hearAnswer(data)
  if ("forkFile" in data) return takeForkFile(data)
  if (host) take(data)
  else early.push(data)
}
tellFailures()
