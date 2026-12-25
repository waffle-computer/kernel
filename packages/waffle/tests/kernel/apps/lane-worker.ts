/** The Worker that answers all lanes, without the browser's locks. The test plays the page. */
import "../../../kernel/core-install.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import type { NumberedAdapter } from "../../../kernel/lane/adapters.ts"
import { LaneHost } from "../../../kernel/lane/lane-host.ts"
import type { RunnerNews, ToLaneWorker } from "../../../kernel/lane/messages.ts"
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
  /** What the page had told of before this Worker started. */
  readonly adapters: readonly NumberedAdapter[]
  /** Programs are compiled only once the page has lost a Worker. */
  readonly isSlow?: boolean | undefined
  /** No byte of a program's file ever comes from the disk. */
  readonly isStuck?: boolean | undefined
}
export type ToLane =
  | LaneStart
  | Extract<ToLaneWorker, { lost: number } | { killed: number } | { adapter: unknown }>
export interface Failed {
  readonly failed: string
}
export type FromLane = Failed | RunnerNews

const post = (message: FromLane, moved: Transferable[] = []): void => postMessage(message, moved)
const lost = Promise.withResolvers<void>()
class StuckFiles extends Files {
  override waited(): number {
    return BLOCK
  }
}
let host: LaneHost | undefined
function start({ memory, at, bell, image, adapters, isSlow, isStuck }: LaneStart): void {
  addFeatures()
  const OwnFiles = isStuck ? StuckFiles : Files
  host = new LaneHost(
    new Kernel(memory, at, LANES, bell),
    new OwnFiles(memory, at, LANES + 1),
    new SystemImage(image),
    {
      spare: 1,
      askTurn: (turn) => void setImmediate(turn),
      async compile(id, source, checked, signal) {
        if (isSlow) await lost.promise
        const admission = { admitter: async () => rewriteInterruptsOwned }
        return compile(id, source, admission, checked, signal)
      },
      companion: () => Promise.reject(new Error("no program forks here")),
      onWanted: (wanted, init) => post({ wanted, init }, [init.port]),
      onStarting: (starting) => post({ starting }),
      onSpent: (spent) => post({ spent }),
      onRefused: (refused) => post({ refused }),
      diagnostic: (text) => console.error(text),
    },
  )
  for (const adapter of adapters) host.hearOf(adapter)
  // Bun tells nobody of a rejection here, and the test would wait for ever.
  host.open().catch((error: unknown) => post({ failed: String(error) }))
}
onmessage = ({ data }: MessageEvent<ToLane>) => {
  if ("adapter" in data) return host!.hearOf(data.adapter)
  if ("killed" in data) return host!.kill(data.killed)
  if (!("lost" in data)) return start(data)
  host!.lose(data.lost)
  lost.resolve()
}
