/** Answers that depend only on the host and the program's memory. */
import {
  clockErrno,
  EFAULT,
  ERANGE,
  type GuestMemory,
  KERNEL_RELEASE,
  writeByteString,
  writeU64,
} from "./wire.ts"

const RESOLUTION_NS = 1_000_000

export const clockResolution = (guest: GuestMemory) => (clock: number, out: number) => {
  const errno = clockErrno(guest, clock, out)
  if (errno !== 0) return errno
  writeU64(guest.view, out >>> 0, RESOLUTION_NS)
  return 0
}

export const unameRelease = (guest: GuestMemory) => (out: number, capacity: number) => {
  if (!guest.holds(out >>> 0, capacity >>> 0)) return EFAULT
  if (capacity >>> 0 <= KERNEL_RELEASE.length) return ERANGE
  writeByteString(`${KERNEL_RELEASE}\0`, guest.bytes, out >>> 0)
  return 0
}
