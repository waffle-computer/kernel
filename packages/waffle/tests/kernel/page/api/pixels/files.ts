/** The same open reference can read a mapped prefix, then ordinary file bytes. */
import type { PixelFile } from "../../../../../kernel/page/api/pixels/copy.ts"
import { PixelReads } from "../../../../../kernel/page/api/pixels/handles.ts"
import { Ending } from "../../../../../kernel/page/own/ending.ts"

export class FileParts implements PixelFile {
  sizeCalls = 0
  visits = 0
  closes = 0
  beforeVisit?: (signal: AbortSignal) => Promise<void>
  afterVisit?: () => void

  constructor(
    public bytes: Uint8Array,
    readonly partSize = bytes.length,
  ) {}

  async size(): Promise<number> {
    this.sizeCalls++
    return this.bytes.length
  }
  async visit(
    offset: number,
    length: number,
    signal: AbortSignal,
    copy: (bytes: Uint8Array) => void,
  ): Promise<void> {
    this.visits++
    await this.beforeVisit?.(signal)
    signal.throwIfAborted()
    const left = this.partSize - (offset % this.partSize)
    copy(this.bytes.subarray(offset, offset + Math.min(left, length)))
    this.afterVisit?.()
  }
  async close(): Promise<void> {
    this.closes++
  }
}

export function pageWith(file: PixelFile) {
  const ending = new Ending()
  const pixels = new PixelReads(ending, async () => file)
  const done = (): void => {}
  const end = (save = done): Promise<void> => ending.end({ kill: done, save, leave: done })
  return { pixels, end }
}

export const image = {
  width: 3,
  height: 3,
  offset: 1n,
  stride: 8,
  bytesPerPixel: 2,
  rects: [{ x: 1, y: 0, width: 2, height: 3 }],
}
export const pattern = () => Uint8Array.from({ length: 23 }, (_, i) => i)
export const wanted = Uint8Array.of(3, 4, 5, 6, 11, 12, 13, 14, 19, 20, 21, 22)
