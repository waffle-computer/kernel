import { wakeDirectory } from "../../proc/directory.js"
import { OwnerLaneView, type OwnerRequestArea } from "../../proc/owner/lane.js"

interface ResponderInit {
  readonly area: OwnerRequestArea
  readonly doorbell: SharedArrayBuffer
  readonly directory: SharedArrayBuffer
  readonly replyResult: number
  readonly count: number
}

self.onmessage = ({ data }: MessageEvent<ResponderInit>) => {
  const lane = new OwnerLaneView(data.area)
  const doorbell = new Int32Array(data.doorbell)
  let remaining = data.count
  self.postMessage({ ready: true })
  while (remaining > 0) {
    const seq = Atomics.load(doorbell, 0)
    const claimed = lane.claim()
    if (claimed) {
      lane.complete(claimed.id, data.replyResult)
      wakeDirectory(data.directory)
      remaining--
      continue
    }
    Atomics.wait(doorbell, 0, seq)
  }
}
