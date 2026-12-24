import type { DiskFile } from "./disk-file.ts"

const SPARE_BYTES = 1 << 20
/** The most that `getRandomValues` fills in one call. */
const RANDOM_BYTES = 1 << 16

/** What no file system makes smaller, so that it really takes the room. */
function noise(): Uint8Array {
  const bytes = new Uint8Array(SPARE_BYTES)
  for (let at = 0; at < SPARE_BYTES; at += RANDOM_BYTES)
    crypto.getRandomValues(bytes.subarray(at, at + RANDOM_BYTES))
  return bytes
}

/**
 * Room on the device that is kept for Firefox. When a page is left while the device is full, Firefox opens none of the
 * site's files for writing any more, also when there is room again and after a restart. So a file beside the volume holds
 * some room as long as the volume is open, and gives it back before the page goes.
 */
export class SpareRoom {
  private file: DiskFile | undefined
  /** Goes up with each `close`, because a file that opens after that must not stay open. */
  private closes = 0
  constructor(private readonly open: () => Promise<DiskFile>) {}

  /** Whoever gets none goes on without it. */
  async take(): Promise<void> {
    if (this.file) return
    const { closes } = this
    try {
      const file = await this.open()
      if (closes !== this.closes) return file.close()
      this.file = file
      // A Worker that was stopped has left it as it was.
      if (file.getSize() < SPARE_BYTES) file.write(noise(), { at: 0 })
    } catch {
      // The device is full already, or the file has ended.
    }
  }
  giveBack(): void {
    try {
      this.file?.truncate(0)
    } catch {
      // It has ended.
    }
  }
  close(): void {
    this.giveBack()
    this.closes++
    this.file?.close()
    this.file = undefined
  }
}
