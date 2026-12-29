/** Run the real disk receiver through preparation and setup, and through a canceled download. */
import type { PageCase } from "../case.ts"
import { pageCore } from "../../../hosts/page-core.ts"
import { holdPrograms } from "./held-programs.ts"
import { inVolume, leftBy, until, withRuntime } from "./tools.ts"

const LINKED = "disk instance linked"
const PREPARED = "disk preparation returned"
const SETUP = "ordinary setup arrived"
const ASKED = "root requested"
const ROOT = "root available"
const LOCK = "first lock requested"

const scriptURL = (script: string): string =>
  URL.createObjectURL(new Blob([script], { type: "text/javascript" }))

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
    // Register before the receiver. A Worker can run listeners in registration order even with capture.
    const setup = scriptURL(`
      addEventListener("message", ({data}) => {
        if ("pageLock" in data) postMessage(${JSON.stringify(SETUP)})
      })
    `)
    const script = `
      import ${JSON.stringify(setup)}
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
    const url = scriptURL(script)
    const seen: string[] = []
    try {
      const disk = (): Worker => observedDisk(url, seen)
      const options = inVolume("life-link-once", { workers: { disk } })
      await withRuntime(options, (runtime) => runtime.filesystem.ready())
      return seen
    } finally {
      URL.revokeObjectURL(url)
      URL.revokeObjectURL(setup)
    }
  },
}

/** The release timer will be due when the page next gets to hear the Worker's answer. */
const BUSY_MS = 1300
function busyPage(): void {
  for (const end = performance.now() + BUSY_MS; performance.now() < end;);
}

async function giveUp(onDrop?: () => void): Promise<readonly unknown[]> {
  let returned = false
  const left = await leftBy(async () => {
    const programs = holdPrograms(inVolume("life-gave-up"), onDrop)
    try {
      await withRuntime(programs.options, (runtime) =>
        Promise.race([programs.held, runtime.filesystem.ready()]),
      )
      returned = await until(programs.returned)
    } finally {
      programs.end()
    }
  })
  return [returned, left]
}

const droppedDisk: PageCase = {
  name: "the first disk returns shared memory when the page gives up during downloads",
  right: [
    [true, {}],
    [true, {}],
  ],
  async got(place) {
    await place.runtime.dispose()
    return [await giveUp(), await giveUp(busyPage)]
  },
}

export const diskCases = pageCore.core ? [linkedDisk, droppedDisk] : [linkedDisk]
