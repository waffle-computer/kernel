import { EAGAIN, EINVAL, EIO, ENOTTY, EPERM } from "../../core/control/errno.ts"
import { ProcessError, Signal } from "../types.js"
import type { TtyCaller } from "./caller.js"
import type { TtyControllerHost, TtyOpResult, TtyParkContext } from "./controller.js"
import type { TtyDiscipline } from "./discipline.js"
import { encodeTtyDescriptorReply, type DecodedTtyEndpoint } from "./endpoint.js"
import {
  decodeTermios,
  decodeWinsize,
  encodeTermios,
  encodeWinsize,
  TERMIOS_BYTES,
  TtyFlowAction,
  TtyFlushSelector,
  TtyIoctl,
  TtyRole,
  type Termios,
  type TtyTableWriter,
  WINSIZE_BYTES,
} from "./table.js"
import { TtyWaiterKind, type TtyWaiter } from "./waiters.js"

function fail(errno: number, message: string): ProcessError {
  return new ProcessError(errno, message)
}

function encodeU32(value: number): Uint8Array {
  const out = new Uint8Array(Uint32Array.BYTES_PER_ELEMENT)
  new DataView(out.buffer).setUint32(0, value >>> 0, true)
  return out
}

/** Requests Linux serves only on a PTY master (`ptm_unix98_ops`); a slave gets ENOTTY. */
const MASTER_ONLY_IOCTLS: ReadonlySet<number> = new Set([
  TtyIoctl.TIOCGPTN,
  TtyIoctl.TIOCSPTLCK,
  TtyIoctl.TIOCGPTLCK,
  TtyIoctl.TIOCGPTPEER,
])

interface IoctlPair {
  readonly slot: number
  readonly discipline: TtyDiscipline
  locked: boolean
  openable: boolean
  pendingHostAttach: boolean
  sid: number
  foregroundPgid: number
  readonly waiters: TtyWaiter[]
}

interface IoctlEntry {
  readonly pair: IoctlPair
  readonly role: TtyRole
}

export interface TtyIoctlAccess {
  readonly host: TtyControllerHost
  readonly writer: TtyTableWriter
  requireHeldEndpoint(holder: number, endpointId: number): IoctlEntry
  checkFirstPassStopped(caller: TtyCaller): TtyOpResult | undefined
  checkMutateAuthorization(caller: TtyCaller, entry: IoctlEntry): void
  checkSlaveMutate(caller: TtyCaller, pair: IoctlPair): void
  controllingPairFor(caller: TtyCaller): IoctlPair | undefined
  setControllingTty(pid: number, slot: number | undefined): void
  setForeground(pair: IoctlPair, pgid: number): void
  attachSessionToPair(pair: IoctlPair, sid: number, pgid: number): void
  detachSessionFromPair(pair: IoctlPair): void
  openPeerByMaster(caller: TtyCaller, masterEndpointId: number, flags: number): DecodedTtyEndpoint
  applyTermiosDirect(pair: IoctlPair, next: Termios, flushInput: boolean): readonly number[]
  afterIoProgress(pair: IoctlPair, signals: readonly number[]): void
  wakeWaiters(pair: IoctlPair): void
  publish(pair: IoctlPair): void
}

/** Dispatch all 18 Linux generic TTY ioctl requests. */
export function dispatchTtyIoctl(
  access: TtyIoctlAccess,
  caller: TtyCaller,
  endpointId: number,
  request: number,
  argInt: number,
  payload: Uint8Array,
  park?: TtyParkContext,
): TtyOpResult {
  const entry = access.requireHeldEndpoint(caller.holder, endpointId)
  const req = request >>> 0
  // Linux's hung_up_tty_ioctl: a slave whose master closed refuses every request.
  if (entry.role === TtyRole.SLAVE && !entry.pair.discipline.masterOpen)
    throw fail(req === TtyIoctl.TIOCSPGRP ? ENOTTY : EIO, "TTY slave is hung up")
  const stopped = access.checkFirstPassStopped(caller)
  if (stopped) return stopped
  const termiosResult = tryIoctlTermios(access, caller, entry, req, argInt, payload, park)
  if (termiosResult) return termiosResult
  const sessionResult = tryIoctlSession(access, caller, entry, req, argInt)
  if (sessionResult) return sessionResult
  return ioctlPtyDevice(access, caller, entry, endpointId, req, argInt, payload)
}

function tryIoctlTermios(
  access: TtyIoctlAccess,
  caller: TtyCaller,
  entry: IoctlEntry,
  req: number,
  argInt: number,
  payload: Uint8Array,
  park?: TtyParkContext,
): TtyOpResult | undefined {
  const pair = entry.pair
  switch (req) {
    case TtyIoctl.TCGETS: {
      const out = new Uint8Array(TERMIOS_BYTES)
      encodeTermios(pair.discipline.getTermios(), out)
      return { kind: "done", result: 0, payload: out }
    }
    case TtyIoctl.TCSETS:
      return handleTcsets(access, caller, entry, payload, false, false)
    case TtyIoctl.TCSETSW:
      return handleTcsets(access, caller, entry, payload, true, false, park)
    case TtyIoctl.TCSETSF:
      return handleTcsets(access, caller, entry, payload, true, true, park)
    case TtyIoctl.TCFLSH:
      return handleTcflsh(access, caller, entry, argInt)
    case TtyIoctl.TCSBRK:
      return handleTcsbrk(access, caller, entry, argInt, park)
    case TtyIoctl.TCXONC:
      return handleTcxonc(access, caller, entry, argInt)
    default:
      return undefined
  }
}

function tryIoctlSession(
  access: TtyIoctlAccess,
  caller: TtyCaller,
  entry: IoctlEntry,
  req: number,
  argInt: number,
): TtyOpResult | undefined {
  const pair = entry.pair
  switch (req) {
    case TtyIoctl.TIOCGPGRP: {
      if (entry.role === TtyRole.SLAVE && access.controllingPairFor(caller) !== pair) {
        throw fail(ENOTTY, "descriptor is not the caller's controlling terminal")
      }
      return { kind: "done", result: 0, payload: encodeU32(pair.foregroundPgid) }
    }
    case TtyIoctl.TIOCSPGRP:
      return handleTiocspgrp(access, caller, entry, argInt)
    case TtyIoctl.TIOCGSID: {
      if (entry.role === TtyRole.SLAVE && access.controllingPairFor(caller) !== pair) {
        throw fail(ENOTTY, "descriptor is not the caller's controlling terminal")
      }
      if (pair.sid === 0) throw fail(ENOTTY, "terminal has no controlling session")
      return { kind: "done", result: 0, payload: encodeU32(pair.sid) }
    }
    case TtyIoctl.TIOCSCTTY:
      return handleTiocsctty(access, caller, entry)
    case TtyIoctl.TIOCNOTTY:
      return handleTiocnotty(access, caller, entry)
    default:
      return undefined
  }
}

function ioctlPtyDevice(
  access: TtyIoctlAccess,
  caller: TtyCaller,
  entry: IoctlEntry,
  endpointId: number,
  req: number,
  argInt: number,
  payload: Uint8Array,
): TtyOpResult {
  const pair = entry.pair
  if (MASTER_ONLY_IOCTLS.has(req) && entry.role !== TtyRole.MASTER) {
    throw fail(ENOTTY, `TTY ioctl 0x${req.toString(16)} requires a PTY master`)
  }
  switch (req) {
    case TtyIoctl.TIOCGWINSZ: {
      const out = new Uint8Array(WINSIZE_BYTES)
      encodeWinsize(pair.discipline.getWinsize(), out)
      return { kind: "done", result: 0, payload: out }
    }
    case TtyIoctl.TIOCSWINSZ:
      return handleTiocswinsz(access, caller, entry, payload)
    case TtyIoctl.TIOCGPTN:
      return { kind: "done", result: 0, payload: encodeU32(pair.slot) }
    case TtyIoctl.TIOCSPTLCK:
      pair.locked = argInt !== 0
      access.publish(pair)
      return { kind: "done", result: 0 }
    case TtyIoctl.TIOCGPTLCK:
      return { kind: "done", result: 0, payload: encodeU32(pair.locked ? 1 : 0) }
    case TtyIoctl.TIOCGPTPEER: {
      const peer = access.openPeerByMaster(caller, endpointId, argInt)
      return { kind: "done", result: 0, payload: encodeTtyDescriptorReply(peer) }
    }
    case TtyIoctl.FIONREAD: {
      const count =
        entry.role === TtyRole.MASTER
          ? pair.discipline.pendingOutputBytes
          : pair.discipline.fionreadBytes
      return { kind: "done", result: 0, payload: encodeU32(count) }
    }
    default:
      throw fail(ENOTTY, `unsupported TTY ioctl 0x${req.toString(16)}`)
  }
}

function handleTiocswinsz(
  access: TtyIoctlAccess,
  caller: TtyCaller,
  entry: IoctlEntry,
  payload: Uint8Array,
): TtyOpResult {
  const pair = entry.pair
  access.checkMutateAuthorization(caller, entry)
  if (payload.byteLength < WINSIZE_BYTES) throw fail(EINVAL, "truncated winsize payload")
  const changed = pair.discipline.setWinsize(decodeWinsize(payload))
  if (changed && pair.sid > 0 && pair.foregroundPgid > 0) {
    access.host.signalGroup(pair.sid, pair.foregroundPgid, Signal.SIGWINCH)
  }
  access.writer.notifySlot(pair.slot)
  return { kind: "done", result: 0 }
}

function handleTcflsh(
  access: TtyIoctlAccess,
  caller: TtyCaller,
  entry: IoctlEntry,
  argInt: number,
): TtyOpResult {
  const pair = entry.pair
  access.checkMutateAuthorization(caller, entry)
  if (
    argInt !== TtyFlushSelector.TCIFLUSH &&
    argInt !== TtyFlushSelector.TCOFLUSH &&
    argInt !== TtyFlushSelector.TCIOFLUSH
  ) {
    throw fail(EINVAL, "invalid TCFLSH selector")
  }
  const signals = pair.discipline.flush(argInt)
  access.afterIoProgress(pair, signals)
  return { kind: "done", result: 0 }
}

function handleTcsbrk(
  access: TtyIoctlAccess,
  caller: TtyCaller,
  entry: IoctlEntry,
  argInt: number,
  park?: TtyParkContext,
): TtyOpResult {
  const pair = entry.pair
  access.checkMutateAuthorization(caller, entry)
  if (argInt !== 0 && pair.discipline.pendingOutputBytes > 0 && pair.discipline.masterOpen) {
    if (!park) return { kind: "done", result: -EAGAIN }
    park.onPark()
    pair.waiters.push({
      kind: TtyWaiterKind.DRAIN,
      imageKey: caller.imageKey,
      caller,
      role: entry.role,
      flushInput: false,
      park,
      interrupted: false,
      settled: false,
    })
    return { kind: "parked" }
  }
  return { kind: "done", result: 0 }
}

function handleTcxonc(
  access: TtyIoctlAccess,
  caller: TtyCaller,
  entry: IoctlEntry,
  argInt: number,
): TtyOpResult {
  access.checkMutateAuthorization(caller, entry)
  if (
    argInt !== TtyFlowAction.TCOOFF &&
    argInt !== TtyFlowAction.TCOON &&
    argInt !== TtyFlowAction.TCIOFF &&
    argInt !== TtyFlowAction.TCION
  ) {
    throw fail(EINVAL, "invalid TCXONC action")
  }
  return { kind: "done", result: 0 }
}

function handleTcsets(
  access: TtyIoctlAccess,
  caller: TtyCaller,
  entry: IoctlEntry,
  payload: Uint8Array,
  drain: boolean,
  flushInput: boolean,
  park?: TtyParkContext,
): TtyOpResult {
  const pair = entry.pair
  access.checkMutateAuthorization(caller, entry)
  if (payload.byteLength < TERMIOS_BYTES) throw fail(EINVAL, "truncated termios payload")
  const next = decodeTermios(payload)
  if (drain && pair.discipline.pendingOutputBytes > 0 && pair.discipline.masterOpen) {
    if (!park) return { kind: "done", result: -EAGAIN }
    park.onPark()
    pair.waiters.push({
      kind: TtyWaiterKind.DRAIN,
      imageKey: caller.imageKey,
      caller,
      role: entry.role,
      termios: next,
      flushInput,
      park,
      interrupted: false,
      settled: false,
    })
    return { kind: "parked" }
  }
  const signals = access.applyTermiosDirect(pair, next, flushInput)
  access.afterIoProgress(pair, signals)
  return { kind: "done", result: 0 }
}

function handleTiocspgrp(
  access: TtyIoctlAccess,
  caller: TtyCaller,
  entry: IoctlEntry,
  pgid: number,
): TtyOpResult {
  if (caller.forkChild) {
    throw fail(EPERM, "terminal session control is unsupported in fork child mode")
  }
  const pair = entry.pair
  if (entry.role !== TtyRole.SLAVE)
    throw fail(ENOTTY, "TIOCSPGRP requires a controlling terminal slave")
  if (access.controllingPairFor(caller) !== pair) {
    throw fail(ENOTTY, "descriptor is not the caller's controlling terminal")
  }
  if (!Number.isInteger(pgid) || pgid <= 0) throw fail(EINVAL, "invalid process group id")
  access.checkSlaveMutate(caller, pair)
  if (pair.sid !== caller.sid) throw fail(EPERM, "terminal belongs to a different session")
  if (!access.host.hasLiveGroupInSession(caller.sid, pgid)) {
    throw fail(EPERM, "target process group is not in the caller's session")
  }
  access.setForeground(pair, pgid)
  access.wakeWaiters(pair)
  access.publish(pair)
  return { kind: "done", result: 0 }
}

function handleTiocsctty(
  access: TtyIoctlAccess,
  caller: TtyCaller,
  entry: IoctlEntry,
): TtyOpResult {
  if (caller.forkChild) {
    throw fail(EPERM, "terminal session control is unsupported in fork child mode")
  }
  const pair = entry.pair
  if (entry.role !== TtyRole.SLAVE) throw fail(EINVAL, "TIOCSCTTY requires a PTY slave descriptor")
  if (!pair.openable || !pair.discipline.masterOpen) {
    throw fail(EIO, "cannot attach hung-up terminal as controlling terminal")
  }
  if (caller.logicalPid !== caller.sid) {
    throw fail(EPERM, "only a session leader can acquire a controlling terminal")
  }
  if (pair.sid === caller.sid) {
    access.setControllingTty(caller.logicalPid, pair.slot)
    return { kind: "done", result: 0 }
  }
  if (pair.sid !== 0 || pair.pendingHostAttach) {
    throw fail(EPERM, "terminal is already controlled by another session")
  }
  const existing = access.controllingPairFor(caller)
  if (existing && existing !== pair) {
    throw fail(EPERM, "session already has a controlling terminal")
  }
  access.attachSessionToPair(pair, caller.sid, caller.pgid)
  return { kind: "done", result: 0 }
}

function handleTiocnotty(
  access: TtyIoctlAccess,
  caller: TtyCaller,
  entry: IoctlEntry,
): TtyOpResult {
  if (caller.forkChild) {
    throw fail(EPERM, "terminal session control is unsupported in fork child mode")
  }
  const pair = entry.pair
  if (entry.role !== TtyRole.SLAVE || access.controllingPairFor(caller) !== pair) {
    throw fail(ENOTTY, "descriptor is not the caller's controlling terminal")
  }
  if (caller.logicalPid !== caller.sid) {
    // Non-leader detaches only its own /dev/tty association; session leader retains ctty.
    access.setControllingTty(caller.logicalPid, undefined)
    return { kind: "done", result: 0 }
  }
  const sid = pair.sid
  const fg = pair.foregroundPgid
  access.detachSessionFromPair(pair)
  if (sid > 0 && fg > 0) {
    access.host.signalGroup(sid, fg, Signal.SIGHUP)
    access.host.signalGroup(sid, fg, Signal.SIGCONT)
  }
  access.publish(pair)
  return { kind: "done", result: 0 }
}
