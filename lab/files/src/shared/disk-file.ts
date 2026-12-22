/**
 * The only way to a volume's bytes. A `FileSystemSyncAccessHandle` fits as it is, and a test can put its own in place.
 *
 * What the store relies on, and nothing more:
 * - `write` may take fewer bytes than asked without an error, and may throw after it has written some. What it wrote can
 *   be read back at once, also through a file that is opened later.
 * - `read` past the end gives fewer bytes.
 * - `truncate` to a larger size fills with zeros. It may throw, and then the size is as before.
 * - After `flush` has returned, everything written or truncated before it survives a crash. After it has thrown, nothing
 *   is known about what was written since the last one that returned.
 * - A crash keeps, loses or tears each 512-byte sector written since that flush, in any order.
 */
export interface DiskFile {
  read(into: Uint8Array, options: { at: number }): number
  write(from: Uint8Array, options: { at: number }): number
  flush(): void
  getSize(): number
  truncate(size: number): void
  close(): void
}

const OPEN_LIMIT_MS = 8000
const LOOK_AGAIN_MS = 5
interface Openable { createSyncAccessHandle(): Promise<DiskFile> }

/** Open the file of volume `name`, or make it. A Worker that was just stopped may hold it a moment longer. */
export async function openDiskFile(name: string): Promise<DiskFile> {
  const root = await navigator.storage.getDirectory()
  const file = await root.getFileHandle(name, { create: true })
  const end = performance.now() + OPEN_LIMIT_MS
  for (;;) {
    try {
      return await (file as unknown as Openable).createSyncAccessHandle()
    } catch (error) {
      if (performance.now() > end) throw error
      await new Promise((again) => setTimeout(again, LOOK_AGAIN_MS))
    }
  }
}
