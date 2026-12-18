import { NetHost } from "../../browser/net/host.js"
import { NetRequestType } from "../../browser/net/protocol.js"
import { RingReader } from "../../browser/net/ring.js"
import { startWorkerCpuClock } from "../../browser/worker/cpu-clock.js"
import type { DirectoryHandle } from "../../proc/directory.js"

interface Request {
  laneId: number
  lane: SharedArrayBuffer
  ring: SharedArrayBuffer
  process: DirectoryHandle
  time: Int32Array
}

self.onmessage = ({ data }: MessageEvent<Request>) => {
  const { laneId, lane, process, ring, time } = data
  const host = new NetHost(
    ring,
    (message) => {
      if (message.type === NetRequestType.TCP_CONNECT) self.postMessage(message.reply)
    },
    undefined,
    { shared: true },
  )
  const now = () => Atomics.load(time, 0)
  const clock = startWorkerCpuClock({
    lane,
    laneId,
    process,
    secondary: false,
    now,
    boot: { sinceBoot: now, bootEpochMs: 0 },
  })
  try {
    host.connect("127.0.0.1", 8501)
    // Run without a park until the test releases this phase.
    while (Atomics.load(time, 1) === 0) continue
    const reader = new RingReader(ring)
    reader.wait(reader.generation(), -1)
  } finally {
    clock.stop()
    host.dispose()
  }
}
