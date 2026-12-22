import { describeFailures } from "../../core/control/error-causes.js"
import { EAGAIN, ENOMEM, SUCCESS } from "../../core/control/errno.js"
import { GuestFault, guestOutcome } from "../../core/control/guest-exit.js"
import { awaitStartPermit, ParkLaneWord, PermitState } from "../../core/control/park-lane.js"
import type { ActiveDataRange } from "../../memory/active-data.js"
import { PAGE_BYTES } from "../../memory/wasm-pages.js"
import {
  ArrayBufferConstructor,
  Int32ArrayConstructor,
  Uint32ArrayConstructor,
  Uint8ArrayConstructor,
  WasmInstanceConstructor,
  arrayBufferLength,
  atomicsCompareExchange,
  atomicsLoad,
  isFailedAllocation,
  isInstance,
  isUint32Array,
  mathMax,
  mathMin,
  numberIsSafeInteger,
  rethrowStackExhaustion,
  typedArrayFill,
  typedArrayLength,
  typedArraySet,
  wasmMemoryBuffer,
  wasmMemoryByteLength,
  wasmMemoryBytes,
} from "../../proc/intrinsics.js"
import { isOwnerFaulted } from "../../proc/control.js"
import { readArena } from "./capture.js"
import type { CommandContinuation } from "./continuation.js"
import { ForkError } from "./continuation-types.js"
import { ContinuationFailure } from "./completion.js"
import {
  CapturedMemoryKind,
  SPARSE_SNAPSHOT_PAGE_BYTES,
  type CapturedMemory,
  type RestoreSource,
  type SparseCapturedMemory,
} from "./contracts.js"
import { WorkerMessageType } from "./message-types.js"

type Poison = (error: unknown, errno?: number) => void

/** A private module's memory is made here, so here the engine can have none left for the child. */
function instantiate(
  module: WebAssembly.Module,
  imports: WebAssembly.Imports,
  poison: Poison,
): WebAssembly.Instance {
  try {
    return new WasmInstanceConstructor(module, imports)
  } catch (error) {
    if (isFailedAllocation(error)) poison(error, ENOMEM)
    throw error
  }
}

function validateSparse(captured: SparseCapturedMemory, totalBytes: number): void {
  if (captured.pageBytes !== SPARSE_SNAPSHOT_PAGE_BYTES)
    throw new ContinuationFailure(ForkError.Protocol)
  if (!isUint32Array(captured.indices)) throw new ContinuationFailure(ForkError.Protocol)
  const dataBytes = arrayBufferLength(captured.data)
  const count = typedArrayLength(captured.indices)
  if (dataBytes === undefined || dataBytes !== count * captured.pageBytes)
    throw new ContinuationFailure(ForkError.Protocol)
  const maxPages = totalBytes / captured.pageBytes
  let previous = -1
  for (let i = 0; i < count; i++) {
    const index = captured.indices[i]!
    if (index <= previous || index >= maxPages) throw new ContinuationFailure(ForkError.Protocol)
    previous = index
  }
}

function validateCapturedMemory(captured: CapturedMemory, initialBytes: number): number {
  const { totalBytes } = captured
  if (!numberIsSafeInteger(totalBytes)) throw new ContinuationFailure(ForkError.Protocol)
  const delta = totalBytes - initialBytes
  if (delta < 0 || delta % PAGE_BYTES !== 0) throw new ContinuationFailure(ForkError.Lost)
  if (captured.kind === CapturedMemoryKind.DENSE) {
    const dataBytes = arrayBufferLength(captured.data)
    if (dataBytes === undefined || dataBytes !== totalBytes)
      throw new ContinuationFailure(ForkError.Protocol)
    return delta
  }
  if (captured.kind === CapturedMemoryKind.SPARSE) {
    validateSparse(captured, totalBytes)
    return delta
  }
  throw new ContinuationFailure(ForkError.Protocol)
}

/** Omitted bytes are zero in the parent, and in the child unless instantiation wrote them. */
function clearOmitted(
  target: Uint8Array,
  start: number,
  end: number,
  written: ActiveDataRange,
): void {
  const from = mathMax(start, written.start)
  const to = mathMin(end, written.end)
  if (from < to) typedArrayFill(target, 0, from, to)
}

function installSparse(
  target: Uint8Array,
  captured: SparseCapturedMemory,
  written: ActiveDataRange,
): void {
  const { data, indices, pageBytes } = captured
  const count = typedArrayLength(indices)
  let cursor = 0
  for (let i = 0; i < count; i++) {
    const offset = indices[i]! * pageBytes
    clearOmitted(target, cursor, offset, written)
    const chunk = new Uint8ArrayConstructor(data, i * pageBytes, pageBytes)
    typedArraySet(target, chunk, offset)
    cursor = offset + pageBytes
  }
  clearOmitted(target, cursor, captured.totalBytes, written)
}

function install(memory: WebAssembly.Memory, source: RestoreSource, poison: Poison): void {
  const { snapshot } = source
  const captured = snapshot.memory
  if (!captured) throw new ContinuationFailure(ForkError.Protocol)
  const initialBytes = wasmMemoryByteLength(memory)
  const delta = validateCapturedMemory(captured, initialBytes)
  if (delta > 0) {
    try {
      memory.grow(delta / PAGE_BYTES)
    } catch (error) {
      poison(error, ENOMEM)
      throw error
    }
  }
  const target = wasmMemoryBytes(memory)
  if (captured.kind === CapturedMemoryKind.SPARSE) {
    // Pages past the initial size came from memory.grow, which only adds zeros.
    installSparse(target, captured, source.activeData ?? { start: 0, end: initialBytes })
    // The bootstrap request lives for the whole command. Only the installed bytes remain.
    captured.data = new ArrayBufferConstructor(0)
    captured.indices = new Uint32ArrayConstructor(0)
  } else {
    typedArraySet(target, new Uint8ArrayConstructor(captured.data, 0, captured.totalBytes))
    captured.data = new ArrayBufferConstructor(0)
  }
  readArena(memory, snapshot.arena, snapshot.generation)
}

/** The only way out of restricted restore is through the resumed leaf, on this very stack. */
export async function restoreCommand(
  command: CommandContinuation,
  source: RestoreSource,
  activate: (instance: WebAssembly.Instance, checkControl: () => void) => void,
): Promise<number | null | undefined> {
  const { request, post } = command
  const { id, arena } = source.snapshot
  const control = new Int32ArrayConstructor(source.control)
  const park = request.parkLane!
  const words = new Int32ArrayConstructor(park)
  const failed = () => atomicsLoad(control, 0) !== SUCCESS
  const checkControl = () => {
    if (failed()) command.activationFailed()
  }
  const stopped = () =>
    failed() ||
    atomicsLoad(words, ParkLaneWord.PERMIT) === PermitState.REVOKED ||
    isOwnerFaulted(request.processOwner!.fault)
  let readyPosted = false
  let poisoned = false
  let granted = false
  let activated = false
  const poison: Poison = (error, errno = EAGAIN) => {
    if (granted || poisoned) return
    poisoned = true
    const marked = readyPosted
    if (marked) {
      if (atomicsCompareExchange(control, 0, SUCCESS, errno) !== SUCCESS) return
    } else if (atomicsLoad(control, 0) !== SUCCESS) {
      return
    }
    post({
      type: WorkerMessageType.RESTORE_FAILED,
      id,
      errno,
      message: describeFailures([error]),
      marked,
    })
  }
  function gate(instance: WebAssembly.Instance, memory: WebAssembly.Memory) {
    if (stopped()) return command.fail(ForkError.Lost)
    command.clearLazySlots()
    readArena(memory, arena, source.snapshot.generation)
    readyPosted = true
    post({ type: WorkerMessageType.RESTORE_READY, id })
    if (!awaitStartPermit(park, stopped, () => true)) return command.fail(ForkError.Lost)
    granted = true
    try {
      activate(instance, checkControl)
    } catch (error) {
      rethrowStackExhaustion(error)
      return command.activationFailed()
    }
    checkControl()
    activated = true
    return 0
  }
  try {
    const { rooted } = source.snapshot
    if (typeof rooted !== "boolean") throw new ContinuationFailure(ForkError.Protocol)
    const memory = request.sharedMemory
    if (source.shared) {
      const { guard } = source.shared
      if (
        !memory ||
        source.snapshot.memory ||
        atomicsLoad(new Int32ArrayConstructor(wasmMemoryBuffer(memory), guard.address, 1), 0) !==
          guard.complete
      )
        throw new ContinuationFailure(ForkError.Protocol)
      readArena(memory, arena, source.snapshot.generation)
    } else if (memory) throw new ContinuationFailure(ForkError.Protocol)
    command.restrict((resume) => {
      if (!resume) return stopped() ? command.fail(ForkError.Lost) : SUCCESS
      return gate(instance, image.memory)
    }, poison)
    const instance = instantiate(request.module, command.imports(rooted), poison)
    const image = command.restore(instance)
    if (!memory) install(image.memory, source, poison)
    if (source.companionModule && source.lazyOrdinals && source.lazyOrdinals.length > 0) {
      command.bindRestoreCompanion(source.companionModule, source.lazyOrdinals, poison)
    }
    command.replay(arena)
    if (!activated) command.fail(ForkError.Lost)
    return command.complete(null)
  } catch (error) {
    command.clearLazySlots()
    // Guest code that ran out of stack has left by a trap, which stands for its fault.
    if (granted && isInstance(guestOutcome(error), GuestFault)) throw error
    if (activated) throw command.failure(error)
    if (granted) throw new ContinuationFailure(ForkError.Activation, { cause: error })
    poison(command.failure(error))
  }
}
