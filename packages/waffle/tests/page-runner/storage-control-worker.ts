import { encodeOpfsDirectory, type StorageEntry } from "../../testing/storage-allocation.js"

/** Reports a directory and waits until the runner has written it down. */
async function report(entry: StorageEntry): Promise<void> {
  globalThis.postMessage({ allocation: entry })
  await new Promise<void>((resolve) =>
    globalThis.addEventListener("message", () => resolve(), { once: true }),
  )
}

/** A case that is stopped between two directories: both are reported, and only the second one exists. */
self.onmessage = async (event: MessageEvent<{ name: string }>) => {
  const { name } = event.data
  if (typeof name !== "string") return
  const directories = [name, `${name}-1`].map(encodeOpfsDirectory)
  for (const directory of directories) await report({ kind: "opfs-directory", name: directory })
  const second = directories.at(-1)!
  const root = await navigator.storage.getDirectory()
  await root.getDirectoryHandle(second, { create: true })
  globalThis.postMessage({ interrupted: second })
}
