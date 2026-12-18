import { preview1Executor } from "../../browser/worker.js"
import { wakeVfsLaneLost } from "../../vfs/runtime-bridge.js"
import "../../browser/preview1-worker.js"

// The runtime's Preview 1 Worker, in which a thread loses its filesystem lane at the one point
// where a kill makes its start fail: it has listed its process's descriptors and now reads them.
preview1Executor.setup = ({ request, fs: { client } }) => {
  if (!request.threadEntry) return
  const listSlots = client.listSlots.bind(client)
  client.listSlots = () => {
    const slots = listSlots()
    if (slots.length > 0) wakeVfsLaneLost(request.filesystem)
    return slots
  }
}
