import { cleanupServiceWorker } from "./service-worker-page.js"
import { removeOpfsDirectoryEntry, type StorageEntry } from "../storage-allocation.js"

export async function cleanupStorage(
  entries: readonly StorageEntry[],
  timeout = 8000,
): Promise<StorageEntry[]> {
  const remaining: StorageEntry[] = []
  const deadline = performance.now() + timeout
  for (const entry of entries) {
    const available = deadline - performance.now()
    if (available <= 0) {
      remaining.push(entry)
      continue
    }
    try {
      await boundedDelete(entry, Math.min(2000, available))
    } catch {
      remaining.push(entry)
    }
  }
  return remaining
}
async function boundedDelete(entry: StorageEntry, timeout: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const operation = deleteEntry(entry)
    await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Storage cleanup timeout")), timeout)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function deleteEntry(entry: StorageEntry): Promise<void> {
  switch (entry.kind) {
    case "opfs-directory":
      return removeOpfsDirectoryEntry(entry.name)
    case "service-worker":
      return cleanupServiceWorker(entry)
    default: {
      const exhaustive: never = entry
      return exhaustive
    }
  }
}
