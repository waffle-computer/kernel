/** Turn the caller's rectangles into byte ranges before the first file operation. */
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"

const MAX_DIMENSION = 0x7fff_ffff
const MAX_RECTS = 1024
const MAX_OUTPUT = 64 * 1024 * 1024
// A one-byte column with a large stride may need a separate read for every byte.
const MAX_RUNS = 65_536

export interface Rows {
  readonly start: number
  readonly stride: number
  readonly rowBytes: number
  readonly length: number
}

export interface Layout {
  readonly handle: number
  readonly end: number
  readonly rows: readonly Rows[]
  readonly length: number
}

function invalid(): never {
  throw new VfsErrnoError(Errno.EINVAL, "Invalid image or rectangle")
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function dimension(value: unknown, minimum: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) invalid()
  if (value < minimum || value > MAX_DIMENSION) invalid()
  return value
}

function offsetOf(value: unknown): number {
  if (typeof value === "bigint" && value >= 0n && value <= Number.MAX_SAFE_INTEGER)
    return Number(value)
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid()
  return value
}

export function layoutOf(request: unknown): Layout {
  if (!record(request)) invalid()
  const { handle, rects } = request
  if (typeof handle !== "number") invalid()
  if (!Number.isSafeInteger(handle) || handle <= 0)
    throw new VfsErrnoError(Errno.EBADF, "Invalid read file handle")
  const offset = offsetOf(request.offset)
  const width = dimension(request.width, 1)
  const height = dimension(request.height, 1)
  const stride = dimension(request.stride, 1)
  const cell = dimension(request.bytesPerPixel, 1)
  // All terms are nonnegative. A product too large for exact arithmetic also exceeds the bound.
  if (width * cell > stride) invalid()
  const end = offset + (height - 1) * stride + width * cell
  if (!Number.isSafeInteger(end) || !Array.isArray(rects)) invalid()
  const count = rects.length
  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_RECTS) invalid()

  const rows: Rows[] = []
  let length = 0
  let runs = 0
  for (let i = 0; i < count; i++) {
    const rect: unknown = rects[i]
    if (!record(rect)) invalid()
    const x = dimension(rect.x, 0)
    const y = dimension(rect.y, 0)
    const across = dimension(rect.width, 0)
    const down = dimension(rect.height, 0)
    if (x + across > width || y + down > height) invalid()
    if (across === 0 || down === 0) continue
    const rowBytes = across * cell
    const bytes = rowBytes * down
    length += bytes
    runs += rowBytes === stride ? 1 : down
    if (length > MAX_OUTPUT || runs > MAX_RUNS)
      throw new VfsErrnoError(Errno.ERANGE, "Too many bytes or separate rows to read")
    rows.push({ start: offset + y * stride + x * cell, stride, rowBytes, length: bytes })
  }
  return { handle, end, rows, length }
}
