/**
 * Copies a request to start a program into the window: the record that libc hands over and everything behind its
 * pointers. The kernel's end reads it as it reads the memory of any other program.
 */
import { FileActionKind } from "../abi/calls.ts"
import { isRecord } from "../abi/exec-request.ts"
import { E2BIG, EFAULT, type Guest } from "../abi/wire.ts"

const POINTER_BYTES = 4
const RECORD_BYTES = 28
/** Where the record has pointers, see `lab/abi/exec-request.ts`. */
enum Field {
  PATH = 0,
  ARGV = 4,
  ENVP = 8,
  SEARCH = 12,
  ACTIONS = 16,
  MASK = 20,
  DEFAULT = 24,
}
/** musl's `struct fdop`: the next one, five numbers, and a path up to its NUL. */
const ACTION_NEXT = 0
const ACTION_KIND = 8
const ACTION_PATH = 28
const MASK_BYTES = 8

interface Window {
  room(bytes: number): number
  copyIn(ptr: number, bytes: number, at: number): void
}
class Failure extends Error {
  constructor(readonly errno: number) {
    super()
  }
}

/** Answers where the record is in the window, or a negative errno. */
export function moveRequest(
  guest: Guest,
  view: DataView,
  window: Window,
  ptr: number,
  length: number,
): number {
  const { bytes, view: from } = guest
  const place = (at: number, size: number): number => {
    if (!guest.holds(at, size)) throw new Failure(EFAULT)
    const to = window.room(size)
    if (to === 0) throw new Failure(E2BIG)
    window.copyIn(at, size, to)
    return to
  }
  const lengthOf = (at: number): number => {
    const end = bytes.indexOf(0, at)
    if (end < 0) throw new Failure(EFAULT)
    return end - at + 1
  }
  const text = (at: number): number => (at === 0 ? 0 : place(at, lengthOf(at)))
  const list = (at: number): number => {
    if (at === 0) return 0
    let count = 0
    while (
      guest.holds(at + count * POINTER_BYTES, POINTER_BYTES) &&
      from.getUint32(at + count * POINTER_BYTES, true) !== 0
    )
      count++
    const to = place(at, (count + 1) * POINTER_BYTES)
    for (let i = 0; i < count; i++)
      view.setUint32(
        to + i * POINTER_BYTES,
        text(from.getUint32(at + i * POINTER_BYTES, true)),
        true,
      )
    return to
  }
  const actions = (at: number): number => {
    let before = 0
    let first = 0
    for (; at !== 0; at = from.getUint32(at + ACTION_NEXT, true)) {
      const kind: FileActionKind = from.getInt32(at + ACTION_KIND, true)
      const to = place(
        at,
        ACTION_PATH +
          (kind === FileActionKind.OPEN || kind === FileActionKind.CHDIR
            ? lengthOf(at + ACTION_PATH)
            : 0),
      )
      if (before) view.setUint32(before + ACTION_NEXT, to, true)
      else first = to
      before = to
    }
    return first
  }
  try {
    const at = place(ptr, length)
    if (!isRecord(length)) return at
    const pointer = (field: Field): number => from.getUint32(ptr + field, true)
    view.setUint32(at + Field.PATH, text(pointer(Field.PATH)), true)
    view.setUint32(at + Field.ARGV, list(pointer(Field.ARGV)), true)
    view.setUint32(at + Field.ENVP, list(pointer(Field.ENVP)), true)
    if (length < RECORD_BYTES) return at
    view.setUint32(at + Field.SEARCH, text(pointer(Field.SEARCH)), true)
    view.setUint32(at + Field.ACTIONS, actions(pointer(Field.ACTIONS)), true)
    for (const field of [Field.MASK, Field.DEFAULT])
      view.setUint32(at + field, pointer(field) === 0 ? 0 : place(pointer(field), MASK_BYTES), true)
    return at
  } catch (error) {
    if (error instanceof Failure) return -error.errno
    throw error
  }
}
