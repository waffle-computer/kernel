/** Hold the program image while the page and its disk Worker finish the work that can precede it. */
import { CORE_FILE } from "../../../../../kernel/core/source.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { pageCore } from "../../../hosts/page-core.ts"

const PREPARED = "preparation complete"

function watchDisk(ready: () => void, onDrop?: () => void) {
  const script = `
    import ${JSON.stringify(new URL("/disk-worker.js", location.href).href)}
    addEventListener("message", ({data}) => {
      if ("prepare" in data) postMessage(${JSON.stringify(PREPARED)})
    })
  `
  const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
  let returned = false
  const disk = (): Worker => {
    const worker = new Worker(url, { type: "module" })
    const send = worker.postMessage.bind(worker)
    worker.postMessage = (message: object) => {
      send(message)
      if ("drop" in message) onDrop?.()
    }
    worker.addEventListener("message", (event) => {
      if (event.data?.dropped) returned = true
      if (event.data !== PREPARED) return
      event.stopImmediatePropagation()
      ready()
    })
    return worker
  }
  return { disk, returned: () => returned, end: () => URL.revokeObjectURL(url) }
}

export function holdPrograms(options: RuntimeOptions, onDrop?: () => void) {
  const { fetch } = globalThis
  const asked = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const linked = Promise.withResolvers<void>()
  const needsDisk = pageCore.core && options.filesystem?.storage === "opfs"
  const watch = needsDisk ? watchDisk(linked.resolve, onDrop) : undefined
  const late = (...given: Parameters<typeof fetch>): Promise<Response> => {
    const [source] = given
    const path = source instanceof Request ? source.url : String(source)
    if (!path.endsWith(".wasm") || path.endsWith(CORE_FILE)) return fetch(...given)
    asked.resolve()
    return resume.promise.then(() => fetch(...given))
  }
  globalThis.fetch = late as typeof fetch
  return {
    options: watch ? { ...options, workers: { disk: watch.disk } } : options,
    held: Promise.all([asked.promise, watch && linked.promise]),
    returned: () => watch?.returned() ?? false,
    end() {
      globalThis.fetch = fetch
      resume.resolve()
      watch?.end()
    },
  }
}
