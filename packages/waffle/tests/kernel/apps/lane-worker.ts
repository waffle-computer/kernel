/** The Worker that answers all lanes, without the browser's locks. The test plays the page. */
import "../../../kernel/core-install.ts"
import { LaneHost } from "../../../kernel/lane/lane-host.ts"
import type { FromLaneWorker, RunnerLost, ToLaneWorker } from "../../../kernel/lane/messages.ts"
import { LANES } from "../../../kernel/core.ts"
import { type ImageData, SystemImage } from "../../../kernel/late/system-image.ts"
import { addFeatures } from "../../../kernel/features.ts"
import { compile } from "../../../kernel/worker/compile.ts"
import { type BellOf, Files, Kernel, type KernelLayout } from "../core.ts"

export interface LaneStart {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  readonly bell: BellOf
  readonly image: ImageData
  /** These programs run behind a lane. */
  readonly lanes: readonly string[]
  readonly spins?: number
}
export type ToLane = LaneStart | Extract<ToLaneWorker, { compiled: unknown }> | RunnerLost
export interface Failed {
  readonly failed: string
}
export type FromLane = Extract<FromLaneWorker, { compiled: unknown } | { wanted: number }> | Failed

/** Longer than this Worker looks for something to do before it sleeps. Else it would be luck whether it is asleep by then. */
const COMPILE_MS = 50
const post = (message: FromLane, moved: Transferable[] = []): void => postMessage(message, moved)
let host: LaneHost | undefined
function start({ memory, at, bell, image, lanes, spins }: LaneStart): void {
  addFeatures()
  host = new LaneHost(
    new Kernel(memory, at, LANES, bell),
    new Files(memory, at, LANES + 1),
    new SystemImage(image),
    {
      spare: 1,
      lanes,
      spins,
      askTurn: (turn) => void setImmediate(turn),
      compile: async (id, source, checked, signal) => {
        await Bun.sleep(COMPILE_MS)
        // As in a page, the tool that checks a stranger is loaded with the first one.
        return compile(id, source, { admitter }, checked, signal)
      },
      companion: () => Promise.reject(new Error("no program forks here")),
      share: (compiled) => post({ compiled }),
      onWanted: (wanted, init) => post({ wanted, init }, [init.port]),
      onSpent: () => {},
    },
  )
  // Bun tells nobody of a rejection here, and the test would wait for ever.
  host.open().catch((error: unknown) => post({ failed: String(error) }))
}
const admitter = async () =>
  (await import("../../../interrupt/rewriter-internal.ts")).rewriteInterruptsOwned
onmessage = ({ data }: MessageEvent<ToLane>) => {
  if ("lost" in data) host!.lose(data)
  else if ("compiled" in data) host!.learn(data.compiled)
  else start(data)
}
