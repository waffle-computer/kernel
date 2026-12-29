/** Run the real disk receiver through preparation and setup, and through a canceled download. */
import type { PageCase } from "../case.ts"
import { pageCore } from "../../../hosts/page-core.ts"
import { inVolume, leftBy, until, withRuntime } from "./tools.ts"

const LINKED = "disk instance linked"
const PREPARED = "disk preparation returned"
const SETUP = "ordinary setup arrived"
const ASKED = "root requested"
const ROOT = "root available"
const LOCK = "first lock requested"

function observedDisk(url: string, seen: string[]): Worker {
  const worker = new Worker(url, { type: "module" })
  worker.addEventListener("message", (event) => {
    if (![LINKED, PREPARED, SETUP, ASKED, ROOT, LOCK].includes(event.data)) return
    event.stopImmediatePropagation()
    seen.push(event.data)
  })
  return worker
}

const linkedDisk: PageCase = {
  name: "the first disk links once across preparation and opening",
  right: pageCore.core ? [LINKED, PREPARED, SETUP, ASKED, ROOT, LOCK] : [SETUP, ASKED, ROOT, LOCK],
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
      addEventListener("message", ({data}) => {
        if ("pageLock" in data) postMessage(${JSON.stringify(SETUP)})
      }, true)
      const { getDirectory } = StorageManager.prototype
      StorageManager.prototype.getDirectory = async function (...args) {
        StorageManager.prototype.getDirectory = getDirectory
        postMessage(${JSON.stringify(ASKED)})
        const root = await getDirectory.apply(this, args)
        postMessage(${JSON.stringify(ROOT)})
        return root
      }
      const { request } = LockManager.prototype
      LockManager.prototype.request = function (...args) {
        LockManager.prototype.request = request
        postMessage(${JSON.stringify(LOCK)})
        return request.apply(this, args)
      }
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

/** Leave the page immediately after sending its first shared bytes, before it asks for a volume. */
const droppedDisk: PageCase = {
  name: "the first disk returns shared memory when the page gives up during downloads",
  right: [true, {}],
  async got(place) {
    await place.runtime.dispose()
    const sent = Promise.withResolvers<void>()
    let returned = false
    const disk = (): Worker => {
      const worker = new Worker("/disk-worker.js", { type: "module" })
      const send = worker.postMessage.bind(worker)
      worker.postMessage = (message: object) => {
        send(message)
        if ("prepare" in message) sent.resolve()
      }
      worker.addEventListener("message", ({ data }) => {
        if (data.dropped) returned = true
      })
      return worker
    }
    const left = await leftBy(async () => {
      const options = inVolume("life-gave-up", { workers: { disk } })
      await withRuntime(options, (runtime) =>
        Promise.race([sent.promise, runtime.filesystem.ready()]),
      )
      await until(() => returned)
    })
    return [returned, left]
  },
}

export const diskCases = pageCore.core ? [linkedDisk, droppedDisk] : [linkedDisk]
