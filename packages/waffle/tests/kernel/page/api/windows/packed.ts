/** What `readRects` has to answer, found by a loop over single bytes. */
import type { ReadRectsRequest } from "../../../../../kernel/page/types/files.ts"

export function packed(
  bytes: Uint8Array,
  request: Omit<ReadRectsRequest, "handle">,
): Uint8Array<ArrayBuffer> {
  const { offset, stride, bytesPerPixel, rects } = request
  const out: number[] = []
  for (const { x, y, width, height } of rects)
    for (let at = 0; at < width * height * bytesPerPixel; at++) {
      const row = y + Math.floor(at / (width * bytesPerPixel))
      const column = x * bytesPerPixel + (at % (width * bytesPerPixel))
      out.push(bytes[Number(offset) + row * stride + column]!)
    }
  return Uint8Array.from(out)
}
