/**
 * Copies a request to start a program: the record that libc hands over and everything behind its pointers. It goes into the window, or
 * ahead of the call when it is larger, and the kernel's end reads it as it reads the memory of any other program.
 */
import { FileActionKind } from "../abi/calls.ts"
import { isRecord, MAX_STRING, MAX_STRINGS } from "../abi/exec-request.ts"
import { E2BIG, EFAULT, Gathered, type GuestMemory } from "../abi/wire.ts"

const POINTER_BYTES = 4
const RECORD_BYTES = 36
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

class Failure extends Error {
  constructor(readonly errno: number) {
    super()
  }
}

/**
 * Answers all bytes for the kernel, the record first, or a negative errno. They will be at `start` there, and more than `most` are
 * too many.
 */
export function moveRequest(
  guest: GuestMemory,
  ptr: number,
  length: number,
  start: number,
  most: number,
): Uint8Array | number {
  const all = new Gathered()
  /** Where the next bytes are for the kernel. */
  const here = (): number => {
    if (all.length > most) throw new Failure(E2BIG)
    return start + all.length
  }
  const placeFor = (size: number): number => {
    const at = here()
    all.length += size
    while (all.bytes.length < all.length) all.grow()
    return at
  }
  const put = (bytes: Uint8Array): number => {
    const at = placeFor(bytes.length)
    all.bytes.set(bytes, at - start)
    return at
  }
  const tell = (at: number, words: readonly number[]): void => {
    const view = new DataView(all.bytes.buffer)
    for (const [i, word] of words.entries())
      view.setUint32(at - start + i * POINTER_BYTES, word, true)
  }
  const take = (at: number, size: number): DataView<ArrayBuffer> => {
    const record = guest.take(at, size)
    if (!record) throw new Failure(EFAULT)
    return record
  }
  const text = (from: number): number => {
    if (from === 0) return 0
    const at = here()
    const errno = guest.addString(all, from, MAX_STRING)
    if (errno < 0) throw new Failure(-errno)
    return at
  }
  const list = (from: number): number => {
    if (from === 0) return 0
    const pointers = guest.pointers(from, MAX_STRINGS / POINTER_BYTES)
    if (typeof pointers === "number") throw new Failure(-pointers)
    const at = placeFor((pointers.length + 1) * POINTER_BYTES)
    tell(at, pointers.map(text).concat(0))
    return at
  }
  const actions = (newest: number): number => {
    let before = 0
    let first = 0
    for (let from = newest; from !== 0;) {
      const record = take(from, ACTION_PATH)
      const kind: FileActionKind = record.getInt32(ACTION_KIND, true)
      const at = put(new Uint8Array(record.buffer))
      if (kind === FileActionKind.OPEN || kind === FileActionKind.CHDIR) text(from + ACTION_PATH)
      if (before) tell(before + ACTION_NEXT, [at])
      else first = at
      before = at
      from = record.getUint32(ACTION_NEXT, true)
    }
    return first
  }
  const mask = (from: number): number =>
    from === 0 ? 0 : put(new Uint8Array(take(from, MASK_BYTES).buffer))
  try {
    const record = take(ptr, length)
    const at = put(new Uint8Array(record.buffer))
    // The kernel's end refuses a record that is too short.
    const isWhole = isRecord(length) && length >= EXEC_BYTES
    const move = (field: Field, by: (from: number) => number): void =>
      tell(at + field, [by(record.getUint32(field, true))])
    if (isWhole) {
      move(Field.PATH, text)
      move(Field.ARGV, list)
      move(Field.ENVP, list)
    }
    if (isWhole && length >= RECORD_BYTES) {
      move(Field.SEARCH, text)
      move(Field.ACTIONS, actions)
      move(Field.MASK, mask)
      move(Field.DEFAULT, mask)
    }
    here()
    return all.bytes.subarray(0, all.length)
  } catch (error) {
    if (error instanceof Failure) return -error.errno
    throw error
  }
}
