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
import type { HiddenWake } from "./sleep/wake.js"
import {
  ForkError,
  RestoreMode,
  type ContinuationCompletion,
  type LiveBindings,
} from "./continuation-types.js"
import { ContinuationFailure } from "./completion.js"
import {
  CapturedMemoryKind,
  ForkPausePoint,
  RestoreKind,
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

function prepareRestore(command: CommandContinuation, source: RestoreSource, poison: Poison) {
  const { rooted } = source.snapshot
  if (typeof rooted !== "boolean") throw new ContinuationFailure(ForkError.Protocol)
  const instance = instantiate(command.request.module, command.imports(rooted), poison)
  const image = command.restore(instance)
  if (!source.shared) install(image.memory, source, poison)
  if (source.lazyOrdinals?.length) {
    if (!source.companionModule) throw new ContinuationFailure(ForkError.Protocol)
    command.bindRestoreCompanion(source.companionModule, source.lazyOrdinals, poison)
  }
  return { instance, image }
}

/** Bind the existing process before asking for adoption. The permit publishes only local state. */
export function restoreSleep(
  command: CommandContinuation,
  attempt: HiddenWake,
  bind: (instance: WebAssembly.Instance) => LiveBindings,
  granted: () => void,
): ContinuationCompletion {
  const { request, post } = command
  const { source } = attempt
  const { arena, generation } = source.snapshot
  const park = request.parkLane!
  const words = new Int32ArrayConstructor(park)
  const stopped = () =>
    atomicsLoad(words, ParkLaneWord.PERMIT) === PermitState.REVOKED ||
    isOwnerFaulted(request.processOwner!.fault)
  let staged = false
  function gate(resume: boolean): number {
    if (stopped()) return command.fail(ForkError.Lost)
    if (!resume) return SUCCESS
    if (!staged || atomicsLoad(words, ParkLaneWord.PERMIT) !== PermitState.PENDING)
      return command.fail(ForkError.Closed)
    command.clearLazySlots()
    readArena(image.memory, arena, generation)
    post({ type: WorkerMessageType.WAKE_READY, wake: source.wake })
    if (!awaitStartPermit(park, stopped, () => true)) return command.fail(ForkError.Lost)
    attempt.grant()
    granted()
    command.activateStaged()
    return SUCCESS
  }

  if (
    !command.sleep ||
    !request.runtimeProcess?.exactDescriptors ||
    request.runtimeProcess.bindings.length
  )
    return command.fail(ForkError.Protocol)
  command.restrict(RestoreMode.SLEEP, gate, attempt.poison)
  const { instance, image } = prepareRestore(command, source, attempt.poison)
  try {
    command.stageLiveBindings(bind(instance), source)
    staged = true
    command.replay(arena)
    if (attempt.hidden) command.fail(ForkError.Lost)
    return command.complete(null)
  } catch (error) {
    command.clearLazySlots()
    if (attempt.hidden) attempt.poison(error)
    throw error
  }
}

/** The only way out of restricted restore is through the resumed leaf, on this very stack. */
export async function restoreCommand(
  command: CommandContinuation,
  source: Extract<RestoreSource, { control: SharedArrayBuffer }>,
  activate: (instance: WebAssembly.Instance, checkControl: () => void) => void,
): Promise<ContinuationCompletion | undefined> {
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
    command.restrict(
      RestoreMode.FORK,
      (resume) => {
        if (!resume) return stopped() ? command.fail(ForkError.Lost) : SUCCESS
        return gate(instance, image.memory)
      },
      poison,
    )
    const { instance, image } = prepareRestore(command, source, poison)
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

/** The steps that a restored image leaves to its Worker's bootstrap. */
interface RestoringImage<State> {
  /** Set for an image that slept. */
  readonly wake: HiddenWake | undefined
  checkActive(): void
  /** Observe the process, report the Worker as started and bind it to its process state. */
  setup(): State
  /** Give the instance its live imports and memory. `enter` starts running the guest. */
  bind(instance: WebAssembly.Instance, state: State): { live: LiveBindings; enter(): void }
  awaitPermit(state: State): boolean
  /** The page granted a fork child, which still waits for its start permit. */
  granted(): void
  /** The owner made a woken image the process's main one, so it runs again. */
  adopted(): void
}

/** A sleeper binds before the owner's grant, so a failure can still go back. A child binds after. */
export async function restoreImage<State>(
  command: CommandContinuation,
  source: RestoreSource,
  image: RestoringImage<State>,
): Promise<ContinuationCompletion | undefined> {
  if (source.kind === RestoreKind.SLEEP) {
    const bind = (instance: WebAssembly.Instance) => image.bind(instance, image.setup()).live
    return restoreSleep(command, image.wake!, bind, () => image.adopted())
  }
  return restoreCommand(command, source, (instance, checkControl) => {
    const checkActivation = () => {
      checkControl()
      image.checkActive()
    }
    image.granted()
    const state = image.setup()
    command.pause(ForkPausePoint.AFTER_GRANT, source.snapshot.id, checkActivation)
    checkControl()
    if (!image.awaitPermit(state)) return command.activationFailed()
    checkActivation()
    const { live, enter } = image.bind(instance, state)
    live.dispatcher.enterCritical()
    checkActivation()
    enter()
    command.bind(instance, live)
  })
}
