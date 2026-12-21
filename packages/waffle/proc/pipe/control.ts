import { allocateSharedControl } from "../../memory/allocator.ts"
import { EAGAIN, EBADF, EINTR, EINVAL, ENFILE, EPIPE } from "../../core/control/errno.ts"
import {
  Int32ArrayConstructor,
  numberIsInteger,
  SharedArrayBufferConstructor,
  atomicsAdd,
  atomicsLoad,
  atomicsNotify,
  atomicsWaitAsync,
  objectFreeze,
  scheduleTimeout,
} from "../intrinsics.ts"

export const PipeErrno = objectFreeze({
  AGAIN: EAGAIN,
  BADF: EBADF,
  INTR: EINTR,
  INVAL: EINVAL,
  NFILE: ENFILE,
  PIPE: EPIPE,
})

/** Word indexes of a pipe's control array (`PipeState.control`). */
export const PipeControl = objectFreeze({
  WATCHED: 0,
  READER_EPOCH: 1,
  DISPOSED: 3,
  GENERATION: 5,
})
/** Which owner can release this particular reference, shared by every imported proxy. */
export const PipeLifetime = objectFreeze({ OPEN: 0, CLOSED: 1, KERNEL: 2 } as const)
export type PipeLifetimeState = (typeof PipeLifetime)[keyof typeof PipeLifetime]
/** Whether a writer has a reader: one that is live, one whose slot is still being set up, or none. */
export const PipeReaders = objectFreeze({ LIVE: 0, PENDING: 1, GONE: 2 } as const)
export type PipeReaders = (typeof PipeReaders)[keyof typeof PipeReaders]
/** Values of the pipe control flags. */
export const PipeFlag = objectFreeze({ CLEAR: 0, SET: 1 })
/** Admission generation that no endpoint can enter any more. */
export const PIPE_CLOSED_GENERATION = -1
/** Values of a ring's reference-count word (`Ring.refs`). */
export const RingRefs = objectFreeze({ NONE: 0, FIRST: 1, FROZEN: -1 })
/** A ring's owner word while no process holds the slot. */
export const RING_UNOWNED = 0
/** Bytes of one endpoint cell: its int32 lifetime word, or its descriptor flags word. */
export const ENDPOINT_CELL_BYTES = 4

/** A standalone controller must not wake unrelated pipes in its realm.
 * Controllers in one process directory already share their registry's wake. */
export function defaultPipeWake(
  allocate: (length: number) => SharedArrayBuffer = (length) => allocateSharedControl(length),
): Int32Array {
  return new Int32ArrayConstructor(allocate(Int32ArrayConstructor.BYTES_PER_ELEMENT))
}
export function waitChanged(word: Int32Array, observed: number): Promise<unknown> {
  const result = atomicsWaitAsync(word, 0, observed)
  return Promise.resolve(result.value)
}
/** Wait for `word` to move past `observed`, yielding a macrotask turn when it already moved
 * so continuous traffic cannot starve page MessagePort or timer tasks. */
export async function waitChangedMacrotask(word: Int32Array, observed: number): Promise<void> {
  if (atomicsLoad(word, 0) !== observed) {
    await new Promise<void>((resolve) => scheduleTimeout(resolve, 0))
    return
  }
  const result = atomicsWaitAsync(word, 0, observed)
  if (!result.async) {
    await new Promise<void>((resolve) => scheduleTimeout(resolve, 0))
    return
  }
  await result.value
}
export function notify(word: Int32Array): void {
  atomicsAdd(word, 0, 1)
  atomicsNotify(word, 0)
}
export function validLimit(value: number): boolean {
  return numberIsInteger(value) && value > 0 && value <= 65536
}

export function allocatePipeBuffer(length: number, maxByteLength?: number): SharedArrayBuffer {
  if (maxByteLength === undefined)
    return allocateSharedControl(length, (bytes) => new SharedArrayBufferConstructor(bytes))
  // The configured TypeScript library predates growable shared buffers.
  const SharedBuffer = SharedArrayBufferConstructor as unknown as {
    new (length: number, options: { __proto__: null; maxByteLength: number }): SharedArrayBuffer
  }
  return new SharedBuffer(length, { __proto__: null, maxByteLength })
}
