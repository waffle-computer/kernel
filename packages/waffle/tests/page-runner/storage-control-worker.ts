import { opfsStorageTests } from "../../testing/storage-browser.js"
import type { StorageEntry } from "../../testing/storage-allocation.js"
async function createOpfsDirectory(name: string): Promise<void> {
  const root = await navigator.storage.getDirectory()
  await root.getDirectoryHandle(name, { create: true })
}
self.onmessage = async (event: MessageEvent<{ name: string }>) => {
  const name = event.data.name
  if (typeof name !== "string") return
  let allocations = 0
  const hooks = {
    name: () => name,
    async allocate(entry: StorageEntry) {
      allocations++
      globalThis.postMessage({ allocation: entry })
      await new Promise<void>((resolve) =>
        globalThis.addEventListener("message", () => resolve(), { once: true }),
      )
      if (allocations < 2) return
      await createOpfsDirectory(entry.name)
      globalThis.postMessage({ interrupted: entry.name })
      await new Promise(() => {})
    },
  }
  const fixture = opfsStorageTests("/fs-worker.js", hooks).find(
    (test) => test.label === "OPFS independent workspaces never observe each other's files",
  )
  if (!fixture) throw new Error("Missing actual two-workspace factory case")
  await fixture.run()
}
