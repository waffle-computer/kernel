import { describeFailures } from "../../core/control/error-causes.js"
import { EAGAIN, ENOMEM, SUCCESS } from "../../core/control/errno.js"
import { GuestFault, guestOutcome } from "../../core/control/guest-exit.js"
import { awaitStartPermit, ParkLaneWord, PermitState } from "../../core/control/park-lane.js"
import { PAGE_BYTES } from "../../memory/wasm-pages.js"
import {
  ArrayBufferConstructor,
  Int32ArrayConstructor,
  Uint8ArrayConstructor,
  atomicsLoad,
  atomicsCompareExchange,
  isFailedAllocation,
  isInstance,
  rethrowStackExhaustion,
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
import type { RestoreSource } from "./contracts.js"
import { WorkerMessageType } from "./message-types.js"

type Poison = (error: unknown, errno?: number) => void

/** A private module's memory is made here, so here the engine can have none left for the child. */
function instantiate(
  module: WebAssembly.Module,
  imports: WebAssembly.Imports,
  poison: Poison,
): WebAssembly.Instance {
  try {
    return new WebAssembly.Instance(module, imports)
  } catch (error) {
    if (isFailedAllocation(error)) poison(error, ENOMEM)
    throw error
  }
}

function install(memory: WebAssembly.Memory, source: RestoreSource, poison: Poison): void {
  const { snapshot } = source
  if (!snapshot.memory) throw new ContinuationFailure(ForkError.Protocol)
  const delta = snapshot.memory.byteLength - wasmMemoryByteLength(memory)
  if (delta < 0 || delta % PAGE_BYTES) throw new ContinuationFailure(ForkError.Lost)
  if (delta) {
    try {
      memory.grow(delta / PAGE_BYTES)
    } catch (error) {
      poison(error, ENOMEM)
      throw error
    }
  }
  typedArraySet(wasmMemoryBytes(memory), new Uint8ArrayConstructor(snapshot.memory))
  // The bootstrap request lives for the whole command. Only the installed bytes remain.
  snapshot.memory = new ArrayBufferConstructor(0)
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
    command.replay(arena)
    if (!activated) command.fail(ForkError.Lost)
    return command.complete(null)
  } catch (error) {
    // Guest code that ran out of stack has left by a trap, which stands for its fault.
    if (granted && isInstance(guestOutcome(error), GuestFault)) throw error
    if (activated) throw command.failure(error)
    if (granted) throw new ContinuationFailure(ForkError.Activation, { cause: error })
    poison(command.failure(error))
  }
}
