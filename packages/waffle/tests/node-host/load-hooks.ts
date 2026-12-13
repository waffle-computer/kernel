// Preloaded with `node --import` before the runner: records every module URL this thread
// resolves, so the runner can tell when the page first loads the process implementation.
import { registerHooks } from "node:module"
import { BroadcastChannel, isMainThread, workerData } from "node:worker_threads"
import { hostProbeChannel, LOADED_MODULES } from "./cases.js"

const loaded = new Set<string>()
;(globalThis as { [LOADED_MODULES]?: ReadonlySet<string> })[LOADED_MODULES] = loaded
const filesystem = !isMainThread && workerData?.entry?.endsWith("/dist/adapter/node-fs-worker.js")
if (filesystem) {
  const channel = new BroadcastChannel(hostProbeChannel)
  channel.onmessage = () => {
    channel.postMessage(
      Array.from(loaded).some((url) => url.endsWith("/dist/vfs/hostfs/driver.js")),
    )
  }
  channel.unref()
}
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context)
    if (!filesystem && resolved.url.includes("/vfs/hostfs/")) {
      throw new Error("Host directory driver imported outside its filesystem thread")
    }
    loaded.add(resolved.url)
    return resolved
  },
})
