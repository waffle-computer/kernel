/**
 * Copies a request to start a program into the window: the record that libc hands over and everything behind its
 * pointers. The kernel's end reads it as it reads the memory of any other program.
 */
import { FileActionKind } from "../abi/calls.ts"
import { isRecord, MAX_STRING, MAX_STRINGS } from "../abi/exec-request.ts"
import { E2BIG, EFAULT, Gathered, type GuestMemory } from "../abi/wire.ts"

const POINTER_BYTES = 4
const RECORD_BYTES = 28
/** The first three, which is all that `exec` has. */
const EXEC_BYTES = 12
/** Where the record has pointers, see `abi/exec-request.ts`. */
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
  readonly window: Uint8Array
  readonly view: DataView
  room(bytes: number): number
}
class Failure extends Error {
  constructor(readonly errno: number) {
    super()
  }
}
/** What goes into the window next, when it has a string. */
const next = new Gathered()

/** Answers where the record is in the window, or a negative errno. */
export function moveRequest(guest: GuestMemory, lane: Window, ptr: number, length: number): number {
  const { view } = lane
  const placeFor = (size: number): number => {
    const at = lane.room(size)
    if (at === 0) throw new Failure(E2BIG)
    return at
  }
  const put = (bytes: Uint8Array): number => {
    const at = placeFor(bytes.length)
    lane.window.set(bytes, at)
    return at
  }
  const take = (at: number, size: number): DataView<ArrayBuffer> => {
    const record = guest.take(at, size)
    if (!record) throw new Failure(EFAULT)
    return record
  }
  const addString = (at: number): void => {
    const errno = guest.addString(next, at, MAX_STRING)
    if (errno < 0) throw new Failure(-errno)
  }
  const text = (at: number): number => {
    if (at === 0) return 0
    next.length = 0
    addString(at)
    return put(next.bytes.subarray(0, next.length))
  }
  const list = (at: number): number => {
    if (at === 0) return 0
    const pointers = guest.pointers(at, MAX_STRINGS / POINTER_BYTES)
    if (typeof pointers === "number") throw new Failure(-pointers)
    const to = placeFor((pointers.length + 1) * POINTER_BYTES)
    for (const [i, pointer] of pointers.entries())
      view.setUint32(to + i * POINTER_BYTES, text(pointer), true)
    view.setUint32(to + pointers.length * POINTER_BYTES, 0, true)
    return to
  }
  const actions = (newest: number): number => {
    let before = 0
    let first = 0
    for (let at = newest; at !== 0;) {
      const record = take(at, ACTION_PATH)
      const kind: FileActionKind = record.getInt32(ACTION_KIND, true)
      next.bytes.set(new Uint8Array(record.buffer))
      next.length = ACTION_PATH
      if (kind === FileActionKind.OPEN || kind === FileActionKind.CHDIR) addString(at + ACTION_PATH)
      const to = put(next.bytes.subarray(0, next.length))
      if (before) view.setUint32(before + ACTION_NEXT, to, true)
      else first = to
      before = to
      at = record.getUint32(ACTION_NEXT, true)
    }
    return first
  }
  try {
    const record = take(ptr, length)
    const at = put(new Uint8Array(record.buffer))
    // The kernel's end refuses a record that is too short.
    if (!isRecord(length) || length < EXEC_BYTES) return at
    const pointer = (field: Field): number => record.getUint32(field, true)
    view.setUint32(at + Field.PATH, text(pointer(Field.PATH)), true)
    view.setUint32(at + Field.ARGV, list(pointer(Field.ARGV)), true)
    view.setUint32(at + Field.ENVP, list(pointer(Field.ENVP)), true)
    if (length < RECORD_BYTES) return at
    view.setUint32(at + Field.SEARCH, text(pointer(Field.SEARCH)), true)
    view.setUint32(at + Field.ACTIONS, actions(pointer(Field.ACTIONS)), true)
    for (const field of [Field.MASK, Field.DEFAULT]) {
      const mask = pointer(field)
      const to = mask === 0 ? 0 : put(new Uint8Array(take(mask, MASK_BYTES).buffer))
      view.setUint32(at + field, to, true)
    }
    return at
  } catch (error) {
    if (error instanceof Failure) return -error.errno
    throw error
  }
}
