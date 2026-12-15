import {
  arrayAppend,
  dataViewGetBigUint64,
  dataViewGetUint32,
  dataViewSetBigUint64,
  dataViewSetUint32,
  SetConstructor,
  setAdd,
  setHas,
} from "../intrinsics.ts"
import {
  type Descriptor,
  type DescriptorTable,
  type Readiness,
  type Stream,
} from "../../core/descriptors.js"
import { objectFreeze } from "../intrinsics/core.js"
import type { ControlCells } from "../../core/control/cells.js"
import { EFAULT, ENOSYS } from "../../core/control/errno.js"
import {
  RestartClass,
  RestartError,
  type RestartClassValue,
} from "../../core/control/signal-restart.js"
import type { FileSystem } from "../../core/filesystem.js"
import {
  isSharedSingleInt32,
  PollWakeTracker,
  runUnifiedWaitLoop,
  sameSharedWord,
  streamReportsLocalPending,
  WaitLoopStatus,
  WaitProbeKind,
  WaitWordKind,
  type SelectedWaitWord,
} from "../../core/wasi/wait-loop.js"
import { controlLoad } from "../control.js"
import { ProcessErrno, ProcessError } from "../types.js"
import type { ProcessService } from "../abi.js"
import { NodeKinds } from "../../core/node-kinds.js"

export const PollKind = {
  FD_READ: 0,
  FD_WRITE: 1,
  CHILD_EXIT: 2,
  FS_COMPLETION: 3,
  JOB_EMPTY: 4,
  RETIRED_EXEC_ACCESS: 5,
  CHILD_START: 6,
  FUTEX: 7,
  CHILD_STOP: 8,
  CHILD_CONTINUE: 9,
} as const

function isDirectoryPollKind(kind: number): boolean {
  return (
    kind === PollKind.CHILD_EXIT ||
    kind === PollKind.JOB_EMPTY ||
    kind === PollKind.CHILD_START ||
    kind === PollKind.FUTEX ||
    kind === PollKind.CHILD_STOP ||
    kind === PollKind.CHILD_CONTINUE
  )
}

export type PollSubscription = { readonly kind: number; readonly id: number }
export type Subscription = { kind: number; id: number; userdata: bigint }
type PollWatch = { readonly seen: Set<Stream>; readonly unregister: (() => void)[] }

const READ_READY: Readiness = { readable: true, writable: false, hangup: false }
const RW_READY: Readiness = { readable: true, writable: true, hangup: false }
const NOT_READY: Readiness = { readable: false, writable: false, hangup: false }

export interface PollCapabilities {
  readonly futexReady: boolean
  readonly childStopped: boolean
  readonly childContinued: boolean
}

export function validPollKind(kind: number, capabilities: PollCapabilities): boolean {
  if (
    !Number.isInteger(kind) ||
    kind < PollKind.FD_READ ||
    kind > PollKind.CHILD_CONTINUE ||
    kind === PollKind.RETIRED_EXEC_ACCESS
  )
    return false
  if (kind === PollKind.FUTEX) return capabilities.futexReady
  if (kind === PollKind.CHILD_STOP) return capabilities.childStopped
  if (kind === PollKind.CHILD_CONTINUE) return capabilities.childContinued
  return true
}

function childModePollRejection(kind: number): number | undefined {
  if (
    kind === PollKind.CHILD_EXIT ||
    kind === PollKind.JOB_EMPTY ||
    kind === PollKind.CHILD_START ||
    kind === PollKind.CHILD_STOP ||
    kind === PollKind.CHILD_CONTINUE
  )
    return -ProcessErrno.CHILD
  if (kind === PollKind.FS_COMPLETION || kind === PollKind.FUTEX) return -ENOSYS
  return undefined
}

export function parsePollSubscriptions(
  memoryByteLength: number,
  view: (ptr: number, length: number) => DataView,
  ptr: number,
  count: number,
  childMode: boolean,
  capabilities: PollCapabilities,
): Subscription[] | number {
  if (count > Math.floor(memoryByteLength / 16)) return -EFAULT
  const input = view(ptr, count * 16)
  const subscriptions: Subscription[] = []
  for (let index = 0; index < count; index++) {
    const at = index * 16
    const sub: Subscription = {
      kind: dataViewGetUint32(input, at, true),
      id: dataViewGetUint32(input, at + 4, true),
      userdata: dataViewGetBigUint64(input, at + 8, true),
    }
    if (childMode) {
      const rejected = childModePollRejection(sub.kind)
      if (rejected !== undefined) return rejected
    }
    if (!validPollKind(sub.kind, capabilities)) return -ProcessErrno.INVAL
    subscriptions.push(sub)
  }
  return subscriptions
}

/** Blocking child-wait polls (`waitpid`) use `SYS` (`SA_RESTART`), whereas generic poll is `NOHAND`. */
function pollRestartClass(
  subscriptions: readonly Subscription[],
  timeout: number,
): RestartClassValue {
  if (timeout !== -1 || subscriptions.length === 0) return RestartClass.NOHAND
  for (let i = 0; i < subscriptions.length; i++) {
    const kind = subscriptions[i]!.kind
    if (
      kind !== PollKind.CHILD_EXIT &&
      kind !== PollKind.CHILD_STOP &&
      kind !== PollKind.CHILD_CONTINUE
    ) {
      return RestartClass.NOHAND
    }
  }
  return RestartClass.SYS
}

/** What a filesystem-backed subscription is waiting on: nothing, an in-flight read or write, or a file. */
export const FilesystemWait = objectFreeze({
  PENDING: "pending",
  FILE: "file",
  NONE: "none",
} as const)
export type FilesystemWait = (typeof FilesystemWait)[keyof typeof FilesystemWait]

interface PollScanCallbacks {
  checkFatal(): void
  readiness(sub: Subscription, timeout: number): Readiness | null
  pollFilesystemWait(sub: Subscription): FilesystemWait
}

function scanPollSubscriptions(
  subscriptions: readonly Subscription[],
  timeout: number,
  hasFsSignal: boolean,
  callbacks: PollScanCallbacks,
): {
  ready: { sub: Subscription; flags: number }[]
  waitOnFs: boolean
  sawFile: boolean
  allFs: boolean
} {
  const ready: { sub: Subscription; flags: number }[] = []
  let waitOnFs = false
  let sawFile = false
  let allFs = subscriptions.length > 0
  for (const sub of subscriptions) {
    callbacks.checkFatal()
    const state = callbacks.readiness(sub, timeout)
    callbacks.checkFatal()
    if (
      state &&
      ((sub.kind === PollKind.FD_WRITE ? state.writable : state.readable) ||
        state.hangup ||
        state.error)
    ) {
      ready.push({ sub, flags: state.hangup ? 1 : 0 })
      continue
    }
    if (!hasFsSignal) continue
    const fsWait = callbacks.pollFilesystemWait(sub)
    if (fsWait === FilesystemWait.NONE) allFs = false
    else if (fsWait === FilesystemWait.PENDING) {
      waitOnFs = true
      sawFile = true
    } else sawFile = true
  }
  return { ready, waitOnFs, sawFile, allFs }
}

export interface PollWakeRegistration {
  readonly wake: Int32Array | undefined
  readonly covered: boolean
  dispose(): void
}

interface NonblockingStream extends Stream {
  readonly notification?: Int32Array
  registerWake?(wake: Int32Array): (() => void) | void
}

interface CleanupResult {
  readonly failed: boolean
  readonly error: unknown
}

function invokeCleanup(cleanup: () => void): CleanupResult {
  try {
    cleanup()
    return { failed: false, error: undefined }
  } catch (error) {
    return { failed: true, error }
  }
}

export function releasePollWakes(unregister: (() => void)[]): CleanupResult {
  let failed = false
  let firstError: unknown
  for (let index = unregister.length - 1; index >= 0; index--) {
    const result = invokeCleanup(unregister[index]!)
    if (!result.failed || failed) continue
    failed = true
    firstError = result.error
  }
  unregister.length = 0
  return { failed, error: firstError }
}

export function sameWord(first: Int32Array | undefined, second: Int32Array): boolean {
  return sameSharedWord(first, second)
}

function validWakeWord(word: Int32Array | undefined): Int32Array | undefined {
  return isSharedSingleInt32(word) ? word : undefined
}

export interface PollWakeContext {
  readonly pid: number
  readonly service: ProcessService
  readonly fs: FileSystem
  readonly descriptors: DescriptorTable
  readonly wake?: Int32Array
  readonly park?: Int32Array
  readonly pollRight: bigint
  descriptor(fd: number, rights: bigint): Descriptor
}

function selectProcessPollWord(
  ctx: PollWakeContext,
  subscriptions: readonly PollSubscription[],
  fallbackInterrupt: ControlCells,
): SelectedWaitWord {
  const dirWake = validWakeWord(ctx.wake)
  const park = validWakeWord(ctx.park)
  if (!dirWake && !park) {
    return { kind: WaitWordKind.LEGACY, word: fallbackInterrupt, mixedSources: true }
  }
  if (dirWake) {
    for (let i = 0; i < subscriptions.length; i++) {
      const sub = subscriptions[i]!
      if (isDirectoryPollKind(sub.kind)) return { kind: WaitWordKind.DIRECTORY, word: dirWake }
      if (sub.kind !== PollKind.FD_READ && sub.kind !== PollKind.FD_WRITE) continue
      const resource = ctx.descriptors.get(sub.id >>> 0)?.resource
      if (
        resource &&
        resource.kind !== NodeKinds.FILE &&
        resource.kind !== NodeKinds.DIRECTORY &&
        sameWord(resource.notification, dirWake)
      ) {
        return { kind: WaitWordKind.DIRECTORY, word: dirWake }
      }
    }
  }
  if (park) return { kind: WaitWordKind.PARK, word: park }
  return { kind: WaitWordKind.DIRECTORY, word: dirWake! }
}

function findProcessPollNetNotify(
  ctx: PollWakeContext,
  subscriptions: readonly PollSubscription[],
): Int32Array | undefined {
  for (let i = 0; i < subscriptions.length; i++) {
    const sub = subscriptions[i]!
    if (sub.kind !== PollKind.FD_READ && sub.kind !== PollKind.FD_WRITE) continue
    const resource = ctx.descriptors.get(sub.id >>> 0)?.resource
    if (
      resource &&
      resource.kind !== NodeKinds.FILE &&
      resource.kind !== NodeKinds.DIRECTORY &&
      resource.pollNotify
    ) {
      return resource.pollNotify
    }
  }
  return undefined
}

function hasProcessPollParkLocalPending(
  ctx: PollWakeContext,
  subscriptions: readonly PollSubscription[],
  park: Int32Array | undefined,
): boolean {
  for (let i = 0; i < subscriptions.length; i++) {
    const sub = subscriptions[i]!
    if (sub.kind !== PollKind.FD_READ && sub.kind !== PollKind.FD_WRITE) continue
    const resource = ctx.descriptors.get(sub.id >>> 0)?.resource
    if (!resource || resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY)
      continue
    if (
      streamReportsLocalPending(
        resource,
        sub.kind === PollKind.FD_READ,
        () => {
          const state = resource.readiness()
          return Boolean(
            (sub.kind === PollKind.FD_WRITE ? state.writable : state.readable) ||
            state.hangup ||
            state.error,
          )
        },
        park,
      )
    ) {
      return true
    }
  }
  return false
}

function collectProcessPollStreams(
  ctx: PollWakeContext,
  subscriptions: readonly PollSubscription[],
): { readonly streams: Stream[]; readonly hasNonStreamFd: boolean } {
  const streams: Stream[] = []
  let hasNonStreamFd = false
  for (let i = 0; i < subscriptions.length; i++) {
    const sub = subscriptions[i]!
    if (sub.kind !== PollKind.FD_READ && sub.kind !== PollKind.FD_WRITE) continue
    const resource = ctx.descriptors.get(sub.id >>> 0)?.resource
    if (!resource) continue
    if (resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY) {
      hasNonStreamFd = true
      continue
    }
    arrayAppend(streams, resource)
  }
  return { streams, hasNonStreamFd }
}

function registerNonStreamProcessWakes(
  ctx: PollWakeContext,
  subscriptions: readonly PollSubscription[],
  wake: Int32Array,
  unregister: (() => void)[],
  armWatchKicks: (() => void)[],
): boolean {
  const directory = sameWord(ctx.service.wake, wake)
  const usingPark = ctx.park !== undefined && sameWord(ctx.park, wake)
  let covered = directory || usingPark
  for (let i = 0; i < subscriptions.length; i++) {
    const sub = subscriptions[i]!
    if (sub.kind === PollKind.FD_READ || sub.kind === PollKind.FD_WRITE) continue
    if (
      sub.kind === PollKind.CHILD_EXIT ||
      sub.kind === PollKind.FUTEX ||
      sub.kind === PollKind.CHILD_STOP ||
      sub.kind === PollKind.CHILD_CONTINUE
    ) {
      if (!directory) covered = false
      continue
    }
    if (sub.kind === PollKind.FS_COMPLETION) {
      if (!registerWatchPollWake(ctx, directory, usingPark, unregister, armWatchKicks)) {
        covered = false
      }
      continue
    }
    if (sub.kind === PollKind.JOB_EMPTY || sub.kind === PollKind.CHILD_START) {
      if (directory) continue
      const release =
        sub.kind === PollKind.JOB_EMPTY
          ? ctx.service.registerJobWake?.(ctx.pid, sub.id, wake)
          : ctx.service.registerChildStartWake?.(ctx.pid, sub.id, wake)
      if (!release) {
        covered = false
        continue
      }
      arrayAppend(unregister, release)
    }
  }
  return covered
}

export function sharedPollSource(
  ctx: PollWakeContext,
  sub: PollSubscription,
  wake: Int32Array | undefined,
): boolean {
  if (!wake || sub.kind === PollKind.FS_COMPLETION) return false
  if (isDirectoryPollKind(sub.kind)) return sameWord(ctx.service.wake, wake)
  const stream = ctx.descriptor(sub.id, ctx.pollRight).resource
  if (stream.kind === NodeKinds.FILE || stream.kind === NodeKinds.DIRECTORY) return false
  return sameWord(stream.notification, wake)
}

function registerWatchPollWake(
  ctx: PollWakeContext,
  directory: boolean,
  usingPark: boolean,
  unregister: (() => void)[],
  armWatchKicks: (() => void)[],
): boolean {
  if (ctx.service.filesystemReady) return false
  const armWatchKick = ctx.fs.events?.armWatchKick ?? ctx.fs.watches?.armWatchKick
  if (!armWatchKick) return false
  if (usingPark) return true
  if (!directory) return false
  if (armWatchKicks.length === 0) {
    let disarm = armWatchKick()
    arrayAppend(unregister, () => disarm())
    arrayAppend(armWatchKicks, () => {
      disarm = armWatchKick()
    })
  }
  return true
}

function registerOnePollWake(
  ctx: PollWakeContext,
  sub: PollSubscription,
  wake: Int32Array,
  directory: boolean,
  usingPark: boolean,
  unregister: (() => void)[],
  resources: Set<Stream>,
  notified: Set<Stream>,
  armWatchKicks: (() => void)[],
): boolean {
  if (
    sub.kind === PollKind.CHILD_EXIT ||
    sub.kind === PollKind.FUTEX ||
    sub.kind === PollKind.CHILD_STOP ||
    sub.kind === PollKind.CHILD_CONTINUE
  )
    return directory
  if (sub.kind === PollKind.FS_COMPLETION)
    return registerWatchPollWake(ctx, directory, usingPark, unregister, armWatchKicks)
  if (sub.kind === PollKind.JOB_EMPTY || sub.kind === PollKind.CHILD_START) {
    if (directory) return true
    const release =
      sub.kind === PollKind.JOB_EMPTY
        ? ctx.service.registerJobWake?.(ctx.pid, sub.id, wake)
        : ctx.service.registerChildStartWake?.(ctx.pid, sub.id, wake)
    if (!release) return false
    arrayAppend(unregister, release)
    return true
  }
  const resource = ctx.descriptor(sub.id, ctx.pollRight).resource
  if (resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY) return false
  if (setHas(notified, resource)) return true
  if (setHas(resources, resource)) return false
  setAdd(resources, resource)
  const stream: NonblockingStream = resource
  const shared = sameWord(stream.notification, wake)
  const release = stream.registerWake?.(wake)
  if (release) arrayAppend(unregister, release)
  if (!shared && !release) return false
  setAdd(notified, resource)
  return true
}

export function registerPollWakes(
  ctx: PollWakeContext,
  subscriptions: readonly PollSubscription[],
  wake: Int32Array | undefined,
  unregister: (() => void)[],
  armWatchKicks: (() => void)[] = [],
): boolean {
  if (!wake) return false
  const directory = sameWord(ctx.service.wake, wake)
  const usingPark = ctx.park !== undefined && sameWord(ctx.park, wake)
  let fullyNotified = directory || usingPark
  const resources = new SetConstructor<Stream>()
  const notified = new SetConstructor<Stream>()
  for (let i = 0; i < subscriptions.length; i++) {
    const covered = registerOnePollWake(
      ctx,
      subscriptions[i]!,
      wake,
      directory,
      usingPark,
      unregister,
      resources,
      notified,
      armWatchKicks,
    )
    if (!covered) fullyNotified = false
  }
  return fullyNotified
}

type ReadyPollEvent = { readonly sub: Subscription; readonly flags: number }

interface PollFileSystem extends FileSystem {
  readonly signal?: Int32Array
  ioReadiness?(handle: number, writing: boolean): Readiness
  ioPending?(handle: number, writing: boolean): boolean
  readiness?(request: number): { ready: boolean } | undefined
}

function writePollEvents(output: DataView, ready: readonly ReadyPollEvent[]): void {
  for (let index = 0; index < ready.length; index++) {
    const { sub, flags } = ready[index]!
    const at = index * 16
    dataViewSetBigUint64(output, at, sub.userdata, true)
    dataViewSetUint32(output, at + 8, sub.kind, true)
    dataViewSetUint32(output, at + 12, flags, true)
  }
}

export interface ProcessPollAttemptHost {
  readonly ctx: PollWakeContext
  readonly fsSignal: Int32Array | undefined
  readonly fallbackInterrupt: ControlCells
  readonly checkFatal: () => void
  readonly parkIfStopped?: () => void
  readonly isInterrupted: () => boolean
  readonly now: () => number
  readonly futexReady?: (id: number) => boolean | undefined
  readonly pollWatch: PollWatch
  readonly view: (ptr: number, length: number) => DataView
  readonly outPtr: number
  readonly wait?: (milliseconds: number, word: ControlCells, expected: number) => void
  readonly onCleanup?: () => void
}

function readDescriptorReadiness(
  host: ProcessPollAttemptHost,
  sub: Subscription,
  timeout: number,
): Readiness {
  const { ctx } = host
  const fs = ctx.fs as PollFileSystem
  const resource = ctx.descriptor(sub.id, ctx.pollRight).resource
  if (resource.kind === NodeKinds.FILE) {
    if (sub.kind === PollKind.FD_READ && timeout === 0) return READ_READY
    return fs.ioReadiness?.(resource.handle, sub.kind === PollKind.FD_WRITE) ?? RW_READY
  }
  if (resource.kind === NodeKinds.DIRECTORY) return RW_READY
  if (
    resource.kind === NodeKinds.TERMINAL &&
    !(sub.kind === PollKind.FD_WRITE ? resource.tryWrite : resource.tryRead)
  ) {
    return NOT_READY
  }
  if (resource.unwatchReadiness && !setHas(host.pollWatch.seen, resource)) {
    setAdd(host.pollWatch.seen, resource)
    arrayAppend(host.pollWatch.unregister, () => resource.unwatchReadiness!())
  }
  return resource.readiness()
}

function readPollSubscriptionReadiness(
  host: ProcessPollAttemptHost,
  sub: Subscription,
  timeout: number,
): Readiness | null {
  const { ctx } = host
  if (sub.kind === PollKind.CHILD_STOP || sub.kind === PollKind.CHILD_CONTINUE) {
    const ready =
      sub.kind === PollKind.CHILD_STOP
        ? ctx.service.childStopped?.(ctx.pid, sub.id)
        : ctx.service.childContinued?.(ctx.pid, sub.id)
    return ready ? READ_READY : null
  }
  if (sub.kind === PollKind.FUTEX) {
    const ready = host.futexReady?.(sub.id)
    if (ready === undefined) throw new ProcessError(ProcessErrno.BADF, "unknown futex watch")
    return ready ? READ_READY : null
  }
  if (sub.kind === PollKind.CHILD_START) {
    return ctx.service.startStatus(ctx.pid, sub.id) !== -ProcessErrno.AGAIN ? READ_READY : null
  }
  if (sub.kind === PollKind.JOB_EMPTY) {
    return ctx.service.jobEmpty(ctx.pid, sub.id) ? READ_READY : null
  }
  if (sub.kind === PollKind.CHILD_EXIT) {
    return ctx.service.childExited(ctx.pid, sub.id) ? READ_READY : null
  }
  if (sub.kind === PollKind.FS_COMPLETION) {
    const fs = ctx.fs as PollFileSystem
    const ready = ctx.service.filesystemReady
      ? ctx.service.filesystemReady(ctx.pid, sub.id)
      : fs.readiness?.(sub.id)?.ready
    if (ready === undefined) {
      throw new ProcessError(ENOSYS, "filesystem completion service is unavailable")
    }
    return ready ? READ_READY : null
  }
  return readDescriptorReadiness(host, sub, timeout)
}

function classifyPollFilesystemWait(ctx: PollWakeContext, sub: Subscription): FilesystemWait {
  if (sub.kind === PollKind.FS_COMPLETION) {
    return ctx.service.filesystemReady ? FilesystemWait.NONE : FilesystemWait.PENDING
  }
  if (sub.kind !== PollKind.FD_READ && sub.kind !== PollKind.FD_WRITE) return FilesystemWait.NONE
  const resource = ctx.descriptor(sub.id, ctx.pollRight).resource
  if (resource.kind !== NodeKinds.FILE) return FilesystemWait.NONE
  const fs = ctx.fs as PollFileSystem
  return fs.ioPending?.(resource.handle, sub.kind === PollKind.FD_WRITE)
    ? FilesystemWait.PENDING
    : FilesystemWait.FILE
}

/** Execute one interruptible `runtime_proc.poll` attempt over the shared Dekker wait engine. */
export function executeProcessPollAttempt(
  host: ProcessPollAttemptHost,
  subscriptions: readonly Subscription[],
  timeout: number,
  deadline: number,
): number {
  const { ctx } = host
  const restartClass = pollRestartClass(subscriptions, timeout)
  const unregister: (() => void)[] = []
  const armWatchKicks: (() => void)[] = []
  const wakeTracker = new PollWakeTracker()
  const fsWord = validWakeWord(host.fsSignal)
  const parkWord = validWakeWord(ctx.park)
  const scanCallbacks: PollScanCallbacks = {
    checkFatal: host.checkFatal,
    readiness: (sub, waitMs) => readPollSubscriptionReadiness(host, sub, waitMs),
    pollFilesystemWait: (sub) => classifyPollFilesystemWait(ctx, sub),
  }
  let registeredWord: Int32Array | undefined
  let nonStreamCovered = false
  let fullyNotified = false
  let bindingsChangedDuringPass = false
  let disarmDirectoryWatchKick: (() => void) | undefined
  const clearNonStreamRegistrations = () => {
    disarmDirectoryWatchKick?.()
    disarmDirectoryWatchKick = undefined
    releasePollWakes(unregister)
    armWatchKicks.length = 0
  }
  const clearWakeRegistrations = () => {
    clearNonStreamRegistrations()
    wakeTracker.clear()
  }
  const selectWord = (): SelectedWaitWord => {
    const selected = selectProcessPollWord(ctx, subscriptions, host.fallbackInterrupt)
    if (selected.kind === WaitWordKind.LEGACY) return selected
    if (registeredWord === undefined || !sameSharedWord(registeredWord, selected.word)) {
      clearNonStreamRegistrations()
      registeredWord = selected.word
      nonStreamCovered = registerNonStreamProcessWakes(
        ctx,
        subscriptions,
        selected.word,
        unregister,
        armWatchKicks,
      )
      bindingsChangedDuringPass = true
    }
    const { streams, hasNonStreamFd } = collectProcessPollStreams(ctx, subscriptions)
    const synced = wakeTracker.sync(selected.word, streams)
    if (synced.changed) bindingsChangedDuringPass = true
    fullyNotified = nonStreamCovered && !hasNonStreamFd && !synced.hasUnregisteredAdapter
    return selected
  }
  const outcome = runUnifiedWaitLoop<number>({
    selectWord,
    syncAfterProbe: () => bindingsChangedDuringPass,
    armWatchKick: () => {
      for (let i = 0; i < armWatchKicks.length; i++) armWatchKicks[i]!()
      if (armWatchKicks.length === 0) {
        const arm = ctx.fs.events?.armWatchKick ?? ctx.fs.watches?.armWatchKick
        if (arm) disarmDirectoryWatchKick = arm()
      }
    },
    eventNotifyWord: () => ctx.fs.events?.eventNotifyWord(),
    netPollNotifyWord: () => findProcessPollNetNotify(ctx, subscriptions),
    fsSignalWord: fsWord,
    hasParkLocalPending: () => hasProcessPollParkLocalPending(ctx, subscriptions, parkWord),
    checkFatal: host.checkFatal,
    parkIfStopped: host.parkIfStopped,
    isInterrupted: host.isInterrupted,
    probe: (fsSequence) => {
      bindingsChangedDuringPass = false
      const { ready, waitOnFs, sawFile, allFs } = scanPollSubscriptions(
        subscriptions,
        timeout,
        fsWord !== undefined,
        scanCallbacks,
      )
      if (ready.length > 0) {
        host.checkFatal()
        writePollEvents(host.view(host.outPtr, ready.length * 16), ready)
        return { kind: WaitProbeKind.READY, value: ready.length }
      }
      const remaining = deadline - host.now()
      const useFsWake = allFs && waitOnFs && fsWord !== undefined
      const checkFsWord = allFs && sawFile && fsWord !== undefined
      const recheckChanged = checkFsWord && controlLoad(fsWord, 0) !== fsSequence
      return {
        kind: WaitProbeKind.PENDING,
        waitMs: remaining,
        hasUnregisteredAdapter: !fullyNotified,
        ...(fsWord && (useFsWake || checkFsWord)
          ? {
              fsOverride: {
                word: fsWord,
                seq: fsSequence,
                useFsWake,
                checkFsWord,
                recheckChanged,
              },
            }
          : {}),
      }
    },
    wait: host.wait ? (word, expected, ms) => host.wait!(ms, word, expected) : undefined,
    cleanup: () => {
      clearWakeRegistrations()
      host.onCleanup?.()
    },
  })
  if (outcome.status === WaitLoopStatus.INTERRUPTED) throw new RestartError(restartClass)
  return outcome.status === WaitLoopStatus.READY ? outcome.value : 0
}
