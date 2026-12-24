/** The Worker that answers all lanes, without the browser's locks. The test plays the page. */
import "../../../kernel/core-install.ts"
import { LaneHost } from "../../../kernel/lane/lane-host.ts"
import type { ToLaneWorker } from "../../../kernel/lane/messages.ts"
import { LANES } from "../../../kernel/lane/runners.ts"
import { type ImageData, SystemImage } from "../../../kernel/late/system-image.ts"
import { addFeatures } from "../../../kernel/features.ts"
import { type BellOf, Files, Kernel, type KernelLayout } from "../core.ts"

export interface LaneStart {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  readonly bell: BellOf
  readonly image: ImageData
}
export type ToLane = LaneStart | Extract<ToLaneWorker, { compiled: unknown } | { lost: number }>
/** It asks the page for the Worker with this number. */
export interface Wanted {
  readonly wanted: number
}
export interface Failed {
  readonly failed: string
}

let host: LaneHost | undefined
function start({ memory, at, bell, image }: LaneStart): void {
  addFeatures()
  host = new LaneHost(
    new Kernel(memory, at, LANES, bell),
    new Files(memory, at, LANES + 1),
    new SystemImage(image),
    {
      spare: 1,
      compile: () => Promise.reject(new Error("the page sends what is compiled")),
      companion: () => Promise.reject(new Error("no program forks here")),
      onWanted: (wanted) => postMessage({ wanted } satisfies Wanted),
      onSpent: () => {},
    },
  )
  // Bun tells nobody of a rejection here, and the test would wait for ever.
  host.open().catch((error: unknown) => postMessage({ failed: String(error) } satisfies Failed))
}
onmessage = ({ data }: MessageEvent<ToLane>) => {
  if ("lost" in data) host!.lose(data.lost)
  else if ("compiled" in data) host!.learn(data.compiled)
  else start(data)
}
