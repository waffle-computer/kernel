import { EFAULT, EINVAL, ERANGE, SUCCESS } from "../control/errno.ts"
import { pathByteLength, writePathBytes } from "../path-bytes.ts"
import type { MemoryViews } from "../memory-views.ts"

export function writeCwd(
  memory: MemoryViews,
  getcwd: () => string | number,
  buf: number,
  capacity: number,
  used: number,
): number {
  buf >>>= 0
  capacity >>>= 0
  used >>>= 0
  const bytes = memory.bytes()
  if (buf + capacity > bytes.length || used + 4 > bytes.length) return EFAULT
  if (capacity > 0 && buf < used + 4 && used < buf + capacity) return EINVAL
  const current = getcwd()
  if (typeof current === "number") return current
  const length = pathByteLength(current)
  // Reacquire after the service round trip; another thread may have grown shared memory.
  memory.view().setUint32(used, length, true)
  if (length > capacity) return ERANGE
  writePathBytes(current, memory.range(buf, length))
  return SUCCESS
}
