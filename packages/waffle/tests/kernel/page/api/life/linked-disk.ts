/** Run the real receiver through preparation, setup and go-ahead, counting its actual Wasm instances. */
import type { OwnDiskSetup, PrepareDisk } from "../../../../../kernel/page/disk-messages.ts"
import type { PageCase } from "../case.ts"
import { pageCore } from "../../../hosts/page-core.ts"
import { inVolume, withRuntime } from "./tools.ts"

const LINKED = "disk instance linked"
const PREPARED = "disk preparation returned"

function observedDisk(url: string, seen: string[]): Worker {
  const worker = new Worker(url, { type: "module" })
  worker.addEventListener("message", (event) => {
    if (event.data !== LINKED && event.data !== PREPARED) return
    event.stopImmediatePropagation()
    seen.push(event.data)
  })
  // A slow Worker can miss the speculative send. Give the receiver the same input before setup in that case.
  const send = worker.postMessage.bind(worker)
  let prepared = false
  worker.postMessage = (message: OwnDiskSetup | PrepareDisk) => {
    if ("prepare" in message) prepared = true
    if (!prepared && "core" in message && message.core) {
      const { version, core, at, bell } = message
      send({ version, prepare: core, at, bell } satisfies PrepareDisk)
    }
    send(message)
  }
  return worker
}

export const linkedDisk: PageCase = {
  name: "the first disk links once across preparation and opening",
  right: pageCore.core ? [LINKED, PREPARED] : [],
  async got(place) {
    await place.runtime.dispose()
    const script = `
      import ${JSON.stringify(new URL("/disk-worker.js", location.href).href)}
      WebAssembly.Instance = class extends WebAssembly.Instance {
        constructor(...args) {
          super(...args)
          postMessage(${JSON.stringify(LINKED)})
        }
      }
      addEventListener("message", ({data}) => {
        if ("prepare" in data) postMessage(${JSON.stringify(PREPARED)})
      })
    `
    const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
    const seen: string[] = []
    try {
      const disk = (): Worker => observedDisk(url, seen)
      const options = inVolume("life-link-once", { workers: { disk } })
      await withRuntime(options, (runtime) => runtime.filesystem.ready())
      return seen
    } finally {
      URL.revokeObjectURL(url)
    }
  },
}
