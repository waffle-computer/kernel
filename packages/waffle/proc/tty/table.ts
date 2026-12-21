import type { Readiness } from "../../core/descriptors.js"
import { PollEvent } from "../../core/wasi/poll-event.js"
import {
  checkedTtyTableWords,
  DEFAULT_BOUNDED_PTY_CAPACITY,
  DEFAULT_COMMAND_PTY_CAPACITY,
  DEFAULT_ROOT_PTY_CAPACITY,
  MAX_PTYS_HARD,
  readTtyTableBootTime,
  stampTtyTableBootTimeOnce,
  tryTtyTableCapacity,
  TTY_TABLE_SLOT_WORDS,
  ttyConsoleOffset,
  ttyGroupOffset,
  ttyTableBytes,
  ttyTableCapacity,
} from "../../core/tty-table-boot.js"
import { packedControl } from "../../core/control/cells.js"
import { allocateSharedControl } from "../../memory/control.ts"
import {
  BigInt64ArrayConstructor,
  NumberConstructor,
  bigIntAsIntN,
  atomicsAdd,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  DataViewConstructor,
  dataViewGetUint32,
  dataViewSetUint32,
  MapConstructor,
  mapGet,
  mapSet,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteLength,
  typedArrayByteOffset,
  typedArraySubarray,
  Uint8ArrayConstructor,
} from "../intrinsics.ts"

export {
  DEFAULT_BOUNDED_PTY_CAPACITY,
  DEFAULT_COMMAND_PTY_CAPACITY,
  DEFAULT_ROOT_PTY_CAPACITY,
  MAX_PTYS_HARD,
  tryTtyTableCapacity,
  ttyTableBytes,
  ttyTableCapacity,
}
export const MAX_TTY_GENERATION = 0xffff_ffff
export const TTY_MASTER_INGRESS_CAP = 65_536
export const TTY_READABLE_CAP = 65_536
export const TTY_OUTPUT_CAP = 65_536
export const TTY_MAX_CANON_LINE = 4_096
export const TTY_MAX_CANON_RECORDS = 4_096

/** Musl `struct termios` wire size (4×u32 flags + u8 c_line + 32B c_cc + 3B pad + 2×u32 speeds). */
export const TERMIOS_BYTES = 60
/** POSIX `struct winsize` wire size (4×u16: rows, cols, xpixel, ypixel). */
export const WINSIZE_BYTES = 8

/**
 * The group of every pseudoterminal slave, `/dev/ptmx` and `/dev/tty`: Linux distributions mount
 * devpts with `gid=5` and give the two device nodes to the same `tty` group.
 */
export const TTY_GROUP_ID = 5

/** The two ends of a pseudo-terminal pair. */
export const TtyRole = objectFreeze({ MASTER: "master", SLAVE: "slave" })
export type TtyRole = (typeof TtyRole)[keyof typeof TtyRole]

/** Canonical flags accepted by `tty_openpt`, `tty_open_peer`, and `TIOCGPTPEER`. */
export const TtyOpenFlag = objectFreeze({
  CLOEXEC: 1,
  NONBLOCK: 2,
  NOCTTY: 4,
  RDONLY: 8,
  WRONLY: 16,
})
export const TTY_OPEN_FLAGS_MASK =
  TtyOpenFlag.CLOEXEC |
  TtyOpenFlag.NONBLOCK |
  TtyOpenFlag.NOCTTY |
  TtyOpenFlag.RDONLY |
  TtyOpenFlag.WRONLY

/** Linux generic `c_iflag` bits. */
export const TermiosIFlag = objectFreeze({
  IGNBRK: 0o000001,
  BRKINT: 0o000002,
  IGNPAR: 0o000004,
  ISTRIP: 0o000040,
  INLCR: 0o000100,
  IGNCR: 0o000200,
  ICRNL: 0o000400,
  IXON: 0o002000,
  IXANY: 0o004000,
  IXOFF: 0o010000,
  IMAXBEL: 0o020000,
  IUTF8: 0o040000,
})

/** Linux generic `c_oflag` bits. */
export const TermiosOFlag = objectFreeze({
  OPOST: 0o000001,
  ONLCR: 0o000004,
  OCRNL: 0o000010,
  ONOCR: 0o000020,
  ONLRET: 0o000040,
})

/** Linux generic `c_cflag` bits. */
export const TermiosCFlag = objectFreeze({
  B38400: 0o000017,
  CS8: 0o000060,
  CREAD: 0o000200,
  HUPCL: 0o002000,
})

/** Linux generic `c_lflag` bits. */
export const TermiosLFlag = objectFreeze({
  ISIG: 0o000001,
  ICANON: 0o000002,
  ECHO: 0o000010,
  ECHOE: 0o000020,
  ECHOK: 0o000040,
  ECHONL: 0o000100,
  NOFLSH: 0o000200,
  TOSTOP: 0o000400,
  ECHOCTL: 0o001000,
  IEXTEN: 0o100000,
})

/** Linux generic / musl `c_cc` indices (32 entries). */
export const TermiosCC = objectFreeze({
  VINTR: 0,
  VQUIT: 1,
  VERASE: 2,
  VKILL: 3,
  VEOF: 4,
  VTIME: 5,
  VMIN: 6,
  VSWTC: 7,
  VSTART: 8,
  VSTOP: 9,
  VSUSP: 10,
  VEOL: 11,
  VREPRINT: 12,
  VDISCARD: 13,
  VWERASE: 14,
  VLNEXT: 15,
  VEOL2: 16,
  NCCS: 32,
})

export const POSIX_VDISABLE = 0

/** Linux generic TTY ioctl request numbers. */
export const TtyIoctl = objectFreeze({
  TCGETS: 0x5401,
  TCSETS: 0x5402,
  TCSETSW: 0x5403,
  TCSETSF: 0x5404,
  TCSBRK: 0x5409,
  TCXONC: 0x540a,
  TCFLSH: 0x540b,
  TIOCSCTTY: 0x540e,
  TIOCGPGRP: 0x540f,
  TIOCSPGRP: 0x5410,
  TIOCGWINSZ: 0x5413,
  TIOCSWINSZ: 0x5414,
  FIONREAD: 0x541b,
  TIOCNOTTY: 0x5422,
  TIOCGSID: 0x5429,
  TIOCGPTN: 0x80045430,
  TIOCSPTLCK: 0x40045431,
  TIOCGPTLCK: 0x80045439,
  TIOCGPTPEER: 0x5441,
})

export const TtyFlushSelector = objectFreeze({
  TCIFLUSH: 0,
  TCOFLUSH: 1,
  TCIOFLUSH: 2,
})

export const TtyFlowAction = objectFreeze({
  TCOOFF: 0,
  TCOON: 1,
  TCIOFF: 2,
  TCION: 3,
})

export interface Termios {
  iflag: number
  oflag: number
  cflag: number
  lflag: number
  line: number
  readonly cc: Uint8Array
  ispeed: number
  ospeed: number
}

export interface TtyWinsize {
  readonly rows: number
  readonly cols: number
  readonly xpixel: number
  readonly ypixel: number
}

export function createDefaultTermios(): Termios {
  const cc = new Uint8ArrayConstructor(TermiosCC.NCCS)
  cc[TermiosCC.VINTR] = 0x03 // ^C
  cc[TermiosCC.VQUIT] = 0x1c // ^\
  cc[TermiosCC.VERASE] = 0x7f // DEL
  cc[TermiosCC.VKILL] = 0x15 // ^U
  cc[TermiosCC.VEOF] = 0x04 // ^D
  cc[TermiosCC.VTIME] = 0
  cc[TermiosCC.VMIN] = 1
  cc[TermiosCC.VSTART] = 0x11 // ^Q
  cc[TermiosCC.VSTOP] = 0x13 // ^S
  cc[TermiosCC.VSUSP] = 0x1a // ^Z
  cc[TermiosCC.VEOL] = POSIX_VDISABLE
  cc[TermiosCC.VREPRINT] = 0x12
  cc[TermiosCC.VDISCARD] = 0x0f
  cc[TermiosCC.VWERASE] = 0x17
  cc[TermiosCC.VLNEXT] = 0x16
  cc[TermiosCC.VEOL2] = POSIX_VDISABLE
  return {
    iflag: TermiosIFlag.ICRNL | TermiosIFlag.IMAXBEL | TermiosIFlag.IUTF8,
    oflag: TermiosOFlag.OPOST | TermiosOFlag.ONLCR,
    cflag: TermiosCFlag.B38400 | TermiosCFlag.CS8 | TermiosCFlag.CREAD,
    lflag:
      TermiosLFlag.ISIG |
      TermiosLFlag.ICANON |
      TermiosLFlag.ECHO |
      TermiosLFlag.ECHOE |
      TermiosLFlag.ECHOK |
      TermiosLFlag.ECHOCTL |
      TermiosLFlag.IEXTEN,
    line: 0,
    cc,
    ispeed: 38400,
    ospeed: 38400,
  }
}

export function cloneTermios(src: Termios): Termios {
  const cc = new Uint8ArrayConstructor(TermiosCC.NCCS)
  for (let i = 0; i < TermiosCC.NCCS; i++) cc[i] = src.cc[i] ?? 0
  return {
    iflag: src.iflag >>> 0,
    oflag: src.oflag >>> 0,
    cflag: src.cflag >>> 0,
    lflag: src.lflag >>> 0,
    line: src.line & 0xff,
    cc,
    ispeed: src.ispeed >>> 0,
    ospeed: src.ospeed >>> 0,
  }
}

export function encodeTermios(t: Termios, dst: Uint8Array): void {
  if (typedArrayByteLength(dst) < TERMIOS_BYTES)
    throw new RangeError("termios destination buffer too small")
  const view = new DataViewConstructor(
    typedArrayBuffer(dst),
    typedArrayByteOffset(dst),
    TERMIOS_BYTES,
  )
  dataViewSetUint32(view, 0, t.iflag >>> 0, true)
  dataViewSetUint32(view, 4, t.oflag >>> 0, true)
  dataViewSetUint32(view, 8, t.cflag >>> 0, true)
  dataViewSetUint32(view, 12, t.lflag >>> 0, true)
  dst[16] = t.line & 0xff
  for (let i = 0; i < TermiosCC.NCCS; i++) dst[17 + i] = (t.cc[i] ?? 0) & 0xff
  dst[49] = 0
  dst[50] = 0
  dst[51] = 0
  dataViewSetUint32(view, 52, t.ispeed >>> 0, true)
  dataViewSetUint32(view, 56, t.ospeed >>> 0, true)
}

export function decodeTermios(src: Uint8Array): Termios {
  if (typedArrayByteLength(src) < TERMIOS_BYTES)
    throw new RangeError("termios source buffer too small")
  const view = new DataViewConstructor(
    typedArrayBuffer(src),
    typedArrayByteOffset(src),
    TERMIOS_BYTES,
  )
  const cc = new Uint8ArrayConstructor(TermiosCC.NCCS)
  for (let i = 0; i < TermiosCC.NCCS; i++) cc[i] = src[17 + i] ?? 0
  return {
    iflag: dataViewGetUint32(view, 0, true),
    oflag: dataViewGetUint32(view, 4, true),
    cflag: dataViewGetUint32(view, 8, true),
    lflag: dataViewGetUint32(view, 12, true),
    line: src[16] ?? 0,
    cc,
    ispeed: dataViewGetUint32(view, 52, true),
    ospeed: dataViewGetUint32(view, 56, true),
  }
}

export function encodeWinsize(ws: TtyWinsize, dst: Uint8Array): void {
  if (typedArrayByteLength(dst) < WINSIZE_BYTES)
    throw new RangeError("winsize destination buffer too small")
  const rows = ws.rows & 0xffff
  const cols = ws.cols & 0xffff
  const xpixel = ws.xpixel & 0xffff
  const ypixel = ws.ypixel & 0xffff
  dst[0] = rows & 0xff
  dst[1] = (rows >>> 8) & 0xff
  dst[2] = cols & 0xff
  dst[3] = (cols >>> 8) & 0xff
  dst[4] = xpixel & 0xff
  dst[5] = (xpixel >>> 8) & 0xff
  dst[6] = ypixel & 0xff
  dst[7] = (ypixel >>> 8) & 0xff
}

export function decodeWinsize(src: Uint8Array): TtyWinsize {
  if (typedArrayByteLength(src) < WINSIZE_BYTES)
    throw new RangeError("winsize source buffer too small")
  return {
    rows: (src[0] ?? 0) | ((src[1] ?? 0) << 8),
    cols: (src[2] ?? 0) | ((src[3] ?? 0) << 8),
    xpixel: (src[4] ?? 0) | ((src[5] ?? 0) << 8),
    ypixel: (src[6] ?? 0) | ((src[7] ?? 0) << 8),
  }
}

/**
 * Shared `TtyTable` layout: `capacity` 96-byte slots, then `capacity` 64-bit session/foreground
 * group words, followed by one 8-byte console identity word. The group array changes independently
 * of I/O readiness. The process owner is the sole writer; guests and devfs read coherently via
 * word 0's seqlock.
 */
const SLOT_WORDS = TTY_TABLE_SLOT_WORDS

const W_SEQ = 0
const W_GENERATION = 1
const W_STATE = 2
const W_MASTER_NOTIFY = 3
const W_MASTER_READY = 4
const W_MASTER_NBYTES = 5
const W_SLAVE_NOTIFY = 6
const W_SLAVE_READY = 7
const W_SLAVE_NBYTES = 8
const W_UID = 9
const W_SLAVE_WRITE_ROOM = 10
const W_MODE = 11
const W_MASTER_SPACE = 15
const W_MASTER_IN_SEQ = 16
const W_MASTER_OUT_SEQ = 17
const W_SLAVE_IN_SEQ = 18
const W_SLAVE_OUT_SEQ = 19
const W_MASTER_ENDPOINT_ID = 20
const W_SLAVE_ENDPOINT_ID = 21
const W_MASTER_ERR_HUP_SEQ = 22
const W_SLAVE_ERR_HUP_SEQ = 23

/**
 * Bind a root's shared `TtyTable` to its mounted devfs boot timestamp before publication.
 * Stamps an unstamped (`0n`) table once under its seqlock, accepts an already-matching table
 * without writing, and rejects a table already stamped for a different mount.
 */
export function ensureTtyTableBootTime(buffer: SharedArrayBuffer, timeNs: bigint): TtyTableView {
  stampTtyTableBootTimeOnce(buffer, timeNs)
  return new TtyTableView(buffer)
}

const STATE_LIVE = 1
const STATE_OPENABLE = 2
const STATE_LOCKED = 4

const READY_READABLE = 1
const READY_WRITABLE = 2
const READY_HANGUP = 4
/** Only in a slave's word: its reads never wait (`TtySlotSnapshot.slaveReadsNeverWait`). */
const READY_NEVER_WAITS = 8
/** The write room of an end whose every write is answered at once: no write is longer. */
export const ANY_WRITE_LENGTH = 0x7fff_ffff

function becameSet(prev: number, next: number, bit: number): boolean {
  return (prev & bit) === 0 && (next & bit) !== 0
}

function packReadiness(r: Readiness): number {
  return (
    (r.readable ? READY_READABLE : 0) |
    (r.writable ? READY_WRITABLE : 0) |
    (r.hangup ? READY_HANGUP : 0)
  )
}

function unpackReadiness(bits: number, nbytes: number): Readiness {
  return {
    readable: (bits & READY_READABLE) !== 0,
    writable: (bits & READY_WRITABLE) !== 0,
    hangup: (bits & READY_HANGUP) !== 0,
    nbytes,
  }
}

export interface TtySlotSnapshot {
  readonly slot: number
  readonly generation: number
  readonly live: boolean
  readonly openable: boolean
  readonly locked: boolean
  readonly uid: number
  readonly mode: number
  readonly master: Readiness
  readonly slave: Readiness
  readonly masterIngressSpace: number
  /** A slave read returns at once, whatever is typed. Poll still reports only what is typed. */
  readonly slaveReadsNeverWait: boolean
  /** The longest slave write certain to go in whole. */
  readonly slaveWriteRoom: number
  readonly masterInSeq: number
  readonly masterOutSeq: number
  readonly slaveInSeq: number
  readonly slaveOutSeq: number
  readonly masterEndpointId: number
  readonly slaveEndpointId: number
  readonly masterErrHupSeq: number
  readonly slaveErrHupSeq: number
}

export interface TtySlotPublish {
  readonly generation: number
  readonly live: boolean
  readonly openable: boolean
  readonly locked: boolean
  readonly uid: number
  readonly mode: number
  readonly master: Readiness
  readonly slave: Readiness
  readonly masterIngressSpace?: number
  readonly slaveReadsNeverWait?: boolean
  readonly slaveWriteRoom?: number
  /**
   * A count that moves each time the master gets output to read. The readable bytes alone cannot
   * tell: a read can make room that waiting bytes fill before the next publish.
   */
  readonly masterArrivals?: number
  /** The same for input the slave can read. */
  readonly slaveArrivals?: number
  /** Settings took effect since the previous publication. */
  readonly termiosApplied?: boolean
  readonly masterEndpointId?: number
  readonly slaveEndpointId?: number
}

export function allocateTtyTable(
  allocateShared?: (bytes: number) => SharedArrayBuffer,
  capacity = DEFAULT_COMMAND_PTY_CAPACITY,
): SharedArrayBuffer {
  const size = ttyTableBytes(capacity)
  return allocateShared ? allocateShared(size) : allocateSharedControl(size)
}

function checkedTtyTable(buffer: unknown): Int32Array {
  return checkedTtyTableWords(buffer)
}

function checkedSlot(slot: number, capacity: number): number {
  if (typeof slot !== "number" || slot % 1 !== 0 || slot < 0 || slot >= capacity)
    throw new RangeError("invalid tty slot")
  return slot
}

/** Owner-only writer for `TtyTable`. Updates each slot under its per-slot seqlock. */
export class TtyTableWriter {
  readonly buffer: SharedArrayBuffer
  readonly capacity: number
  private readonly words: Int32Array
  private readonly groups: BigInt64Array
  private readonly consoleCell: BigInt64Array
  private readonly onSlotNotify: ((slot: number) => void) | undefined
  /** The arrivals each slot last published, by role. */
  private readonly arrivals = {
    master: new MapConstructor<number, number>(),
    slave: new MapConstructor<number, number>(),
  }
  constructor(buffer: SharedArrayBuffer, onSlotNotify?: (slot: number) => void) {
    this.capacity = ttyTableCapacity(buffer)
    this.words = checkedTtyTable(buffer)
    this.groups = new BigInt64ArrayConstructor(buffer, ttyGroupOffset(this.capacity), this.capacity)
    this.consoleCell = new BigInt64ArrayConstructor(buffer, ttyConsoleOffset(this.capacity), 1)
    this.buffer = buffer
    this.onSlotNotify = onSlotNotify
  }
  publishConsole(slot: number, generation: number): void {
    atomicsStore(
      this.consoleCell,
      0,
      packedControl(generation >>> 0, checkedSlot(slot, this.capacity) + 1),
    )
  }
  publishForeground(slot: number, sid: number, pgid: number): void {
    atomicsStore(this.groups, checkedSlot(slot, this.capacity), packedControl(sid, pgid))
  }
  publish(slot: number, state: TtySlotPublish): void {
    const base = checkedSlot(slot, this.capacity) * SLOT_WORDS
    const prevMasterBits = atomicsLoad(this.words, base + W_MASTER_READY)
    const prevMasterNbytes = atomicsLoad(this.words, base + W_MASTER_NBYTES)
    const prevMasterSpace = atomicsLoad(this.words, base + W_MASTER_SPACE)
    const prevSlaveBits = atomicsLoad(this.words, base + W_SLAVE_READY)
    const prevSlaveNbytes = atomicsLoad(this.words, base + W_SLAVE_NBYTES)
    const prevGen = atomicsLoad(this.words, base + W_GENERATION)
    const prevState = atomicsLoad(this.words, base + W_STATE)

    const nextMasterBits = packReadiness(state.master)
    const nextSlaveBits =
      packReadiness(state.slave) | (state.slaveReadsNeverWait ? READY_NEVER_WAITS : 0)
    const nextState =
      (state.live ? STATE_LIVE : 0) |
      (state.openable ? STATE_OPENABLE : 0) |
      (state.locked ? STATE_LOCKED : 0)

    const masterNbytes = (state.master.nbytes ?? 0) | 0
    const masterSpace = (state.masterIngressSpace ?? 0) | 0
    const slaveNbytes = (state.slave.nbytes ?? 0) | 0
    const slotChanged = prevGen !== (state.generation | 0) || prevState !== nextState
    const masterArrived = this.arrived(this.arrivals.master, slot, state.masterArrivals)
    // Linux wakes slave readers and writers even for identical settings. Keep this out of the
    // input epoch that restarts interbyte timers on blocking reads.
    const settingsWake = state.termiosApplied === true && !state.slave.hangup
    const slaveOutputWake = settingsWake && state.slave.writable
    const slaveInputEdge =
      this.arrived(this.arrivals.slave, slot, state.slaveArrivals) ||
      (settingsWake && state.slave.readable)

    const seq = atomicsLoad(this.words, base + W_SEQ)
    atomicsStore(this.words, base + W_SEQ, (seq + 1) | 0)
    atomicsStore(this.words, base + W_GENERATION, state.generation | 0)
    atomicsStore(this.words, base + W_STATE, nextState)
    atomicsStore(this.words, base + W_MASTER_READY, nextMasterBits)
    atomicsStore(this.words, base + W_MASTER_NBYTES, masterNbytes)
    atomicsStore(this.words, base + W_MASTER_SPACE, masterSpace)
    atomicsStore(this.words, base + W_SLAVE_READY, nextSlaveBits)
    atomicsStore(this.words, base + W_SLAVE_NBYTES, slaveNbytes)
    atomicsStore(this.words, base + W_SLAVE_WRITE_ROOM, (state.slaveWriteRoom ?? 0) | 0)
    atomicsStore(this.words, base + W_UID, state.uid | 0)
    atomicsStore(this.words, base + W_MODE, state.mode | 0)
    atomicsStore(this.words, base + W_MASTER_ENDPOINT_ID, (state.masterEndpointId ?? 0) | 0)
    atomicsStore(this.words, base + W_SLAVE_ENDPOINT_ID, (state.slaveEndpointId ?? 0) | 0)
    this.bumpRoleEpochs(
      base,
      slotChanged,
      prevMasterBits,
      nextMasterBits,
      prevMasterNbytes,
      masterNbytes,
      prevMasterSpace,
      masterSpace,
      prevSlaveBits,
      nextSlaveBits,
      masterArrived,
      slaveInputEdge,
      slaveOutputWake,
    )
    atomicsStore(this.words, base + W_SEQ, (seq + 2) | 0)

    const masterChanged =
      slotChanged ||
      masterArrived ||
      prevMasterBits !== nextMasterBits ||
      prevMasterNbytes !== masterNbytes ||
      prevMasterSpace !== masterSpace
    const slaveChanged =
      slotChanged ||
      slaveInputEdge ||
      slaveOutputWake ||
      prevSlaveBits !== nextSlaveBits ||
      prevSlaveNbytes !== slaveNbytes
    this.notifyPublished(slot, base, masterChanged, slaveChanged)
  }
  /** Whether bytes arrived since `slot`'s last publish. */
  private arrived(last: Map<number, number>, slot: number, arrivals = 0): boolean {
    const changed = (mapGet(last, slot) ?? 0) !== arrivals
    if (changed) mapSet(last, slot, arrivals)
    return changed
  }
  private bumpRoleEpochs(
    base: number,
    slotChanged: boolean,
    prevMasterBits: number,
    nextMasterBits: number,
    prevMasterNbytes: number,
    masterNbytes: number,
    prevMasterSpace: number,
    masterSpace: number,
    prevSlaveBits: number,
    nextSlaveBits: number,
    masterArrived: boolean,
    slaveInputEdge: boolean,
    slaveOutputWake: boolean,
  ): void {
    const masterInEdge =
      slotChanged ||
      masterArrived ||
      becameSet(prevMasterBits, nextMasterBits, READY_READABLE) ||
      becameSet(prevMasterBits, nextMasterBits, READY_HANGUP)
    const masterOutEdge =
      slotChanged ||
      masterSpace > prevMasterSpace ||
      becameSet(prevMasterBits, nextMasterBits, READY_WRITABLE)
    const slaveInEdge =
      slotChanged ||
      slaveInputEdge ||
      becameSet(prevSlaveBits, nextSlaveBits, READY_READABLE) ||
      becameSet(prevSlaveBits, nextSlaveBits, READY_HANGUP)
    const slaveOutEdge =
      slotChanged ||
      slaveOutputWake ||
      becameSet(prevSlaveBits, nextSlaveBits, READY_WRITABLE) ||
      (masterNbytes < prevMasterNbytes && (nextSlaveBits & READY_WRITABLE) !== 0)
    const masterErrHupEdge =
      slotChanged || (prevMasterBits & READY_HANGUP) !== (nextMasterBits & READY_HANGUP)
    const slaveErrHupEdge =
      slotChanged || (prevSlaveBits & READY_HANGUP) !== (nextSlaveBits & READY_HANGUP)
    if (masterInEdge) atomicsAdd(this.words, base + W_MASTER_IN_SEQ, 1)
    if (masterOutEdge) atomicsAdd(this.words, base + W_MASTER_OUT_SEQ, 1)
    if (slaveInEdge) atomicsAdd(this.words, base + W_SLAVE_IN_SEQ, 1)
    if (slaveOutEdge) atomicsAdd(this.words, base + W_SLAVE_OUT_SEQ, 1)
    if (masterErrHupEdge) atomicsAdd(this.words, base + W_MASTER_ERR_HUP_SEQ, 1)
    if (slaveErrHupEdge) atomicsAdd(this.words, base + W_SLAVE_ERR_HUP_SEQ, 1)
  }
  private notifyPublished(
    slot: number,
    base: number,
    masterChanged: boolean,
    slaveChanged: boolean,
  ): void {
    if (masterChanged) {
      atomicsAdd(this.words, base + W_MASTER_NOTIFY, 1)
      atomicsNotify(this.words, base + W_MASTER_NOTIFY)
    }
    if (slaveChanged) {
      atomicsAdd(this.words, base + W_SLAVE_NOTIFY, 1)
      atomicsNotify(this.words, base + W_SLAVE_NOTIFY)
    }
    if (masterChanged || slaveChanged) this.onSlotNotify?.(slot)
  }
  notifySlot(slot: number): void {
    const base = checkedSlot(slot, this.capacity) * SLOT_WORDS
    atomicsAdd(this.words, base + W_MASTER_NOTIFY, 1)
    atomicsNotify(this.words, base + W_MASTER_NOTIFY)
    atomicsAdd(this.words, base + W_SLAVE_NOTIFY, 1)
    atomicsNotify(this.words, base + W_SLAVE_NOTIFY)
    this.onSlotNotify?.(slot)
  }
}

const DEAD_READINESS: Readiness = objectFreeze({
  readable: true,
  writable: false,
  hangup: true,
  nbytes: 0,
})

/** What the process owner answers at once, as far as the table knows. */
export interface TtyAtOnce {
  /** A read returns at once. */
  readonly read: boolean
  /** The longest write certain to go in whole. */
  readonly writeRoom: number
}

const DEAD_AT_ONCE: TtyAtOnce = objectFreeze({ read: true, writeRoom: ANY_WRITE_LENGTH })

/** Read-only view of `TtyTable` used by guest `TtyEndpoint` proxies and devfs lookups. */
export class TtyTableView {
  readonly buffer: SharedArrayBuffer
  readonly capacity: number
  private readonly words: Int32Array
  private readonly groups: BigInt64Array
  private readonly consoleCell: BigInt64Array
  constructor(buffer: SharedArrayBuffer) {
    this.capacity = ttyTableCapacity(buffer)
    this.words = checkedTtyTable(buffer)
    this.groups = new BigInt64ArrayConstructor(buffer, ttyGroupOffset(this.capacity), this.capacity)
    this.consoleCell = new BigInt64ArrayConstructor(buffer, ttyConsoleOffset(this.capacity), 1)
    this.buffer = buffer
  }
  consoleIdentity(): { readonly slot: number; readonly generation: number } | undefined {
    const word = atomicsLoad(this.consoleCell, 0)
    if (word === 0n) return undefined
    const generation = NumberConstructor((word >> 32n) & 0xffff_ffffn)
    const slot = NumberConstructor(bigIntAsIntN(32, word)) - 1
    if (generation <= 0 || slot < 0 || slot >= this.capacity) return undefined
    return { slot, generation }
  }
  get bootTimeNs(): bigint {
    return readTtyTableBootTime(this.words)
  }
  notificationCell(slot: number, role: TtyRole): Int32Array {
    const base = checkedSlot(slot, this.capacity) * SLOT_WORDS
    const word = base + (role === TtyRole.MASTER ? W_MASTER_NOTIFY : W_SLAVE_NOTIFY)
    return typedArraySubarray(this.words, word, word + 1)
  }
  /** A recycled slot under a different session never supplies the former session's tpgid. */
  foregroundGroup(slot: number, sid: number): number | undefined {
    const word = atomicsLoad(this.groups, checkedSlot(slot, this.capacity))
    if (NumberConstructor(word >> 32n) !== sid) return undefined
    const group = NumberConstructor(bigIntAsIntN(32, word))
    return group > 0 ? group : undefined
  }
  readSlot(slot: number): TtySlotSnapshot {
    const base = checkedSlot(slot, this.capacity) * SLOT_WORDS
    for (;;) {
      const before = atomicsLoad(this.words, base + W_SEQ)
      if ((before & 1) !== 0) continue
      const generation = atomicsLoad(this.words, base + W_GENERATION) >>> 0
      const state = atomicsLoad(this.words, base + W_STATE)
      const masterBits = atomicsLoad(this.words, base + W_MASTER_READY)
      const masterNbytes = atomicsLoad(this.words, base + W_MASTER_NBYTES)
      const masterIngressSpace = atomicsLoad(this.words, base + W_MASTER_SPACE) >>> 0
      const slaveBits = atomicsLoad(this.words, base + W_SLAVE_READY)
      const slaveNbytes = atomicsLoad(this.words, base + W_SLAVE_NBYTES)
      const slaveWriteRoom = atomicsLoad(this.words, base + W_SLAVE_WRITE_ROOM)
      const uid = atomicsLoad(this.words, base + W_UID) >>> 0
      const mode = atomicsLoad(this.words, base + W_MODE) >>> 0
      const masterInSeq = atomicsLoad(this.words, base + W_MASTER_IN_SEQ) | 0
      const masterOutSeq = atomicsLoad(this.words, base + W_MASTER_OUT_SEQ) | 0
      const slaveInSeq = atomicsLoad(this.words, base + W_SLAVE_IN_SEQ) | 0
      const slaveOutSeq = atomicsLoad(this.words, base + W_SLAVE_OUT_SEQ) | 0
      const masterEndpointId = atomicsLoad(this.words, base + W_MASTER_ENDPOINT_ID) >>> 0
      const slaveEndpointId = atomicsLoad(this.words, base + W_SLAVE_ENDPOINT_ID) >>> 0
      const masterErrHupSeq = atomicsLoad(this.words, base + W_MASTER_ERR_HUP_SEQ) | 0
      const slaveErrHupSeq = atomicsLoad(this.words, base + W_SLAVE_ERR_HUP_SEQ) | 0
      const after = atomicsLoad(this.words, base + W_SEQ)
      if (before !== after) continue
      return {
        slot,
        generation,
        live: (state & STATE_LIVE) !== 0,
        openable: (state & STATE_OPENABLE) !== 0,
        locked: (state & STATE_LOCKED) !== 0,
        uid,
        mode,
        master: unpackReadiness(masterBits, masterNbytes),
        slave: unpackReadiness(slaveBits, slaveNbytes),
        masterIngressSpace,
        slaveReadsNeverWait: (slaveBits & READY_NEVER_WAITS) !== 0,
        slaveWriteRoom,
        masterInSeq,
        masterOutSeq,
        slaveInSeq,
        slaveOutSeq,
        masterEndpointId,
        slaveEndpointId,
        masterErrHupSeq,
        slaveErrHupSeq,
      }
    }
  }
  readiness(slot: number, expectedGeneration: number, role: TtyRole): Readiness {
    const snap = this.readSlot(slot)
    const live = snap.live && snap.generation === expectedGeneration >>> 0
    let readiness = DEAD_READINESS
    if (live) readiness = role === TtyRole.MASTER ? snap.master : snap.slave
    return { ...readiness, poll: ttyPollState(role, readiness) }
  }
  /** What a blocking call on an end gets without waiting. A dead end answers every call at once. */
  atOnce(slot: number, expectedGeneration: number, role: TtyRole): TtyAtOnce {
    const snap = this.readSlot(slot)
    if (!snap.live || snap.generation !== expectedGeneration >>> 0) return DEAD_AT_ONCE
    if (role === TtyRole.MASTER)
      return { read: snap.master.readable, writeRoom: snap.masterIngressSpace }
    return {
      read: snap.slave.readable || snap.slaveReadsNeverWait,
      writeRoom: snap.slaveWriteRoom,
    }
  }
}

/**
 * A pseudoterminal end's state as Linux's poll reports it. The master reads what the slave
 * writes: it is readable while those bytes wait, writable while its input has room, and hung up
 * once the last slave closed (`n_tty_poll`). A slave whose master closed is hung up, and every
 * call on it returns at once (`hung_up_tty_poll`).
 */
function ttyPollState(role: TtyRole, readiness: Readiness): number {
  const { POLLIN, POLLOUT, POLLERR, POLLHUP } = PollEvent
  if (role === TtyRole.MASTER) {
    let state = (readiness.nbytes ?? 0) > 0 ? POLLIN : 0
    if (readiness.writable) state |= POLLOUT
    return readiness.hangup ? state | POLLHUP : state
  }
  if (readiness.hangup) return POLLIN | POLLOUT | POLLERR | POLLHUP
  const readable = readiness.readable ? POLLIN : 0
  return readiness.writable ? readable | POLLOUT : readable
}

export interface TtyEpollReadiness {
  readonly mask: number
  readonly inSeq: number
  readonly outSeq: number
  readonly errHupSeq: number
}

/**
 * Authoritative `epoll` readiness and role-independent keyed epochs (`masterInSeq`/`masterOutSeq`
 * vs `slaveInSeq`/`slaveOutSeq`) for a PTY endpoint in `table`.
 */
export function ttyEpollState(
  table: TtyTableView,
  ptyId: number,
  role: TtyRole,
): TtyEpollReadiness {
  const expectedId = ptyId >>> 0
  for (let slot = 0; slot < table.capacity; slot++) {
    const snap = table.readSlot(slot)
    if (!snap.live) continue
    const matchId = role === TtyRole.MASTER ? snap.masterEndpointId : snap.slaveEndpointId
    if (matchId !== expectedId) continue
    const readiness = role === TtyRole.MASTER ? snap.master : snap.slave
    return {
      mask: ttyPollState(role, readiness),
      inSeq: role === TtyRole.MASTER ? snap.masterInSeq : snap.slaveInSeq,
      outSeq: role === TtyRole.MASTER ? snap.masterOutSeq : snap.slaveOutSeq,
      errHupSeq: role === TtyRole.MASTER ? snap.masterErrHupSeq : snap.slaveErrHupSeq,
    }
  }
  return {
    mask: ttyPollState(role, DEAD_READINESS),
    inSeq: -1,
    outSeq: -1,
    errHupSeq: -1,
  }
}

export function ttyIoctlOutputLength(req: number): number {
  if (req === TtyIoctl.TCGETS) return TERMIOS_BYTES
  if (req === TtyIoctl.TIOCGWINSZ) return WINSIZE_BYTES
  if (
    req === TtyIoctl.TIOCGPGRP ||
    req === TtyIoctl.TIOCGSID ||
    req === TtyIoctl.TIOCGPTN ||
    req === TtyIoctl.TIOCGPTLCK ||
    req === TtyIoctl.FIONREAD
  )
    return 4
  return 0
}

export function ttyIoctlInputLength(req: number): number {
  if (req === TtyIoctl.TCSETS || req === TtyIoctl.TCSETSW || req === TtyIoctl.TCSETSF)
    return TERMIOS_BYTES
  if (req === TtyIoctl.TIOCSWINSZ) return WINSIZE_BYTES
  return 0
}

export const TTY_JOB_CONTROL_RETRY_ERRNO = 1024
/** Negative owner-lane reply code returned when a background TTY op stopped its caller. */
export const TTY_JOB_CONTROL_RETRY = -TTY_JOB_CONTROL_RETRY_ERRNO
export const TTY_FORK_CHILD_SIGTTIN_ERRNO = 1025
/** Negative owner-lane reply code asking a Phase 1 fork child to dispatch its local SIGTTIN handler. */
export const TTY_FORK_CHILD_SIGTTIN = -TTY_FORK_CHILD_SIGTTIN_ERRNO
export const TTY_FORK_CHILD_SIGTTOU_ERRNO = 1026
/** Negative owner-lane reply code asking a Phase 1 fork child to dispatch its local SIGTTOU handler. */
export const TTY_FORK_CHILD_SIGTTOU = -TTY_FORK_CHILD_SIGTTOU_ERRNO

export function isTtyIntArgIoctl(req: number): boolean {
  return (
    req === TtyIoctl.TIOCSCTTY ||
    req === TtyIoctl.TIOCNOTTY ||
    req === TtyIoctl.TCFLSH ||
    req === TtyIoctl.TCSBRK ||
    req === TtyIoctl.TCXONC
  )
}
