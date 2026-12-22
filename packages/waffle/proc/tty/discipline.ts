import type { Readiness } from "../../core/descriptors.js"
import { Signal } from "../types.js"
import { ByteRing, EMPTY_BYTES } from "./byte-ring.js"
import {
  ANY_WRITE_LENGTH,
  cloneTermios,
  createDefaultTermios,
  POSIX_VDISABLE,
  TermiosCC,
  TermiosIFlag,
  TermiosLFlag,
  TermiosOFlag,
  TTY_MASTER_INGRESS_CAP,
  TTY_MAX_CANON_LINE,
  TTY_MAX_CANON_RECORDS,
  TTY_OUTPUT_CAP,
  TTY_READABLE_CAP,
  TtyFlushSelector,
  type Termios,
  type TtyWinsize,
  TtyRole,
} from "./table.js"

const NO_SIGNAL = 0
/** The most bytes `OPOST` makes of one: `ONLCR` writes a newline as two. */
const MAX_OUTPUT_EXPANSION = 2
// Waffle commits whole operations at this many emitted bytes. Linux counts
// encoded echo operations instead. Neither rule depends on master write size.
const ECHO_COMMIT_BYTES = 256

interface OutputMark {
  size: number
  column: number
  origin: number
}

// A stop partitions the one output ring. Only the prefix is readable.
// The protected mark may advance past it while echo remains held.
interface StoppedOutput {
  visible: number
  readonly mark: OutputMark
  suppressed: boolean
}

const UTF8_CONTINUATION_MASK = 0xc0
const UTF8_CONTINUATION_TAG = 0x80
/** ASCII bytes the line discipline treats specially. */
const Ascii = {
  BEL: 0x07,
  BS: 0x08,
  TAB: 0x09,
  LF: 0x0a,
  CR: 0x0d,
  SPACE: 0x20,
  ZERO: 0x30,
  NINE: 0x39,
  UPPER_A: 0x41,
  UPPER_Z: 0x5a,
  CARET: 0x5e,
  UNDERSCORE: 0x5f,
  LOWER_A: 0x61,
  LOWER_Z: 0x7a,
  DEL: 0x7f,
} as const
// Toggling bit 6 maps C0 bytes to @ through _, and DEL to ?.
const CARET_TOGGLE = 0x40
const ERASE_COLUMN = new Uint8Array([Ascii.BS, Ascii.SPACE, Ascii.BS])

const TAB_STOP = 8

function tabWidth(column: number): number {
  return TAB_STOP - (column % TAB_STOP)
}

function isEchoControl(b: number): boolean {
  return b === Ascii.DEL || (b < Ascii.SPACE && b !== Ascii.TAB && b !== Ascii.LF)
}

// Linux classifies the first byte of each edit unit, even in UTF-8 mode.
// The high-byte letter range is Latin-1 excluding multiplication and division.
const LATIN1_FIRST_LETTER = 0xc0
const LATIN1_MULTIPLY = 0xd7
const LATIN1_DIVIDE = 0xf7

function isWordByte(b: number): boolean {
  return (
    (b >= Ascii.ZERO && b <= Ascii.NINE) ||
    (b >= Ascii.UPPER_A && b <= Ascii.UPPER_Z) ||
    (b >= Ascii.LOWER_A && b <= Ascii.LOWER_Z) ||
    b === Ascii.UNDERSCORE ||
    (b >= LATIN1_FIRST_LETTER && b !== LATIN1_MULTIPLY && b !== LATIN1_DIVIDE)
  )
}

type ReadableRecord =
  | { kind: "line"; bytes: Uint8Array; offset: number; end: number }
  | { kind: "eof" }

const RAW_CHUNK_BYTES = 4096

export type TtyReadOutcome =
  | { readonly kind: "data"; readonly bytes: Uint8Array; readonly signals: readonly number[] }
  | { readonly kind: "would-block" }
  | { readonly kind: "eio" }

export interface TtyWriteOutcome {
  readonly consumed: number
  readonly signals: readonly number[]
}

/**
 * Pure owner-realm POSIX line discipline and bounded TTY queues (K8 contract).
 * Never touches guest memory or locks; every state change happens synchronously inside one turn.
 */
export class TtyDiscipline {
  readonly masterIngress = new ByteRing(TTY_MASTER_INGRESS_CAP)
  private readonly outputQueue = new ByteRing(TTY_OUTPUT_CAP)
  private stopped?: StoppedOutput
  private readonly canonLine: number[] = []
  // Offsets of the first non-CR after each CR run. A trailing run ends at
  // the edit length. Reprint can skip a whole run once ONOCR suppresses a CR.
  private readonly crEnds: number[] = []
  private literalNext = false
  private records: ReadableRecord[] = []
  private recordHead = 0
  private readableBytes = 0
  private outputCol = 0
  private canonStartCol = 0
  private _inputEpoch = 0
  /** Output bytes the master read or a flush dropped. */
  private outputTaken = 0
  private _inputResetEpoch = 0
  private _termiosEpoch = 0
  private termios: Termios = createDefaultTermios()
  private winsize: TtyWinsize = { rows: 24, cols: 80, xpixel: 0, ypixel: 0 }

  masterOpen = true
  hadSlave = false
  slaveHolds = 0

  /** Moves each time the slave gets input to read, even when a read took as much meanwhile. */
  get inputEpoch(): number {
    return this._inputEpoch
  }
  get inputResetEpoch(): number {
    return this._inputResetEpoch
  }
  get termiosEpoch(): number {
    return this._termiosEpoch
  }
  getTermios(): Termios {
    return cloneTermios(this.termios)
  }
  getWinsize(): TtyWinsize {
    return { ...this.winsize }
  }
  setWinsize(next: TtyWinsize): boolean {
    const rows = next.rows & 0xffff
    const cols = next.cols & 0xffff
    const xpixel = next.xpixel & 0xffff
    const ypixel = next.ypixel & 0xffff
    const changed =
      rows !== this.winsize.rows ||
      cols !== this.winsize.cols ||
      xpixel !== this.winsize.xpixel ||
      ypixel !== this.winsize.ypixel
    this.winsize = { rows, cols, xpixel, ypixel }
    return changed
  }
  get isCanonical(): boolean {
    return (this.termios.lflag & TermiosLFlag.ICANON) !== 0
  }
  get vmin(): number {
    return this.termios.cc[TermiosCC.VMIN] ?? 1
  }
  get vtime(): number {
    return this.termios.cc[TermiosCC.VTIME] ?? 0
  }
  get tostop(): boolean {
    return (this.termios.lflag & TermiosLFlag.TOSTOP) !== 0
  }
  get readableCount(): number {
    return this.records.length - this.recordHead
  }
  get pendingOutputBytes(): number {
    return this.stopped?.visible ?? this.outputQueue.size
  }
  /** Every output byte the master could read so far: a count that grows with each arrival. */
  get outputArrived(): number {
    return this.outputTaken + this.pendingOutputBytes
  }
  get fionreadBytes(): number {
    return this.readableBytes
  }
  private get minOutputFree(): number {
    const opost = (this.termios.oflag & TermiosOFlag.OPOST) !== 0
    const onlcr = (this.termios.oflag & TermiosOFlag.ONLCR) !== 0
    return opost && onlcr ? 2 : 1
  }

  /** Apply termios immediately (caller handles TCSADRAIN/TCSAFLUSH wait/flush before calling). */
  setTermiosNow(next: Termios): readonly number[] {
    const wasCanon = this.isCanonical
    const prevVmin = this.vmin
    const prevVtime = this.vtime
    const copy = cloneTermios(next)
    this.termios = copy
    if ((copy.iflag & TermiosIFlag.IXON) === 0) this.stopped = undefined
    if (wasCanon !== this.isCanonical || prevVmin !== this.vmin || prevVtime !== this.vtime) {
      this._termiosEpoch++
    }
    if (wasCanon && !this.isCanonical) {
      this.literalNext = false
      this.stripEofRecords()
      this.drainCanonLineToRaw()
    }
    return this.drainIngress()
  }

  flush(selector: number): readonly number[] {
    // As on Linux, discarding input does not cancel an already accepted VLNEXT.
    if (selector === TtyFlushSelector.TCIFLUSH || selector === TtyFlushSelector.TCIOFLUSH) {
      this.masterIngress.clear()
      this.truncateEdit(0)
      this.clearReadable()
      this._inputResetEpoch++
    }
    if (selector === TtyFlushSelector.TCOFLUSH || selector === TtyFlushSelector.TCIOFLUSH) {
      const visible = this.pendingOutputBytes
      this.outputTaken += visible
      this.outputQueue.discard(visible)
      this.consumeVisible(visible)
      if (!this.outputQueue.size) {
        this.outputCol = 0
        if (this.stopped) this.commitEcho(this.stopped.mark)
      }
    }
    return this.drainIngress()
  }

  onMasterClose(): void {
    this.literalNext = false
    this.masterOpen = false
    if (this.stopped) this.outputQueue.undoPushes(this.stopped.visible)
    this.stopped = undefined
    this.masterIngress.clear()
    this.truncateEdit(0)
  }

  /** Drop the hung-up slave's unread input once its parked readers settled, as tty_vhangup does. */
  discardSlaveInput(): void {
    this.clearReadable()
  }

  clearAll(): void {
    this.stopped = undefined
    this.literalNext = false
    this.masterIngress.clear()
    this.outputQueue.clear()
    this.truncateEdit(0)
    this.clearReadable()
    this.returnToMargin()
  }

  slaveReadiness(): Readiness {
    let readable: boolean
    if (!this.masterOpen) {
      readable = true
    } else if (this.isCanonical) {
      readable = this.readableCount > 0
    } else {
      const threshold = this.vtime > 0 ? 1 : Math.max(1, this.vmin)
      readable = this.readableBytes >= threshold
    }
    return {
      readable,
      writable: this.canWriteSlave(),
      hangup: !this.masterOpen,
      nbytes: this.readableBytes,
    }
  }

  masterReadiness(): Readiness {
    const slaveGone = this.hadSlave && this.slaveHolds === 0
    return {
      readable: this.pendingOutputBytes > 0 || !this.masterOpen || slaveGone,
      writable: this.masterOpen && this.masterIngress.space > 0,
      hangup: !this.masterOpen || slaveGone,
      nbytes: this.pendingOutputBytes,
    }
  }

  /** Master write: buffers into `masterIngress` and drains in strict byte order. */
  writeMaster(bytes: Uint8Array): TtyWriteOutcome {
    if (!this.masterOpen || bytes.byteLength === 0) return { consumed: 0, signals: [] }
    let consumed = 0
    const signals: number[] = []
    while (consumed < bytes.byteLength) {
      const added = this.masterIngress.pushSlice(bytes, consumed, bytes.byteLength - consumed)
      if (added === 0) break
      consumed += added
      const emitted = this.drainIngress()
      for (let i = 0; i < emitted.length; i++) signals.push(emitted[i]!)
    }
    return { consumed, signals }
  }

  /** Consume only the published prefix before resuming input processing. */
  readMaster(maxBytes: number): TtyReadOutcome {
    if (maxBytes === 0) return { kind: "data", bytes: EMPTY_BYTES, signals: [] }
    const visible = this.pendingOutputBytes
    if (visible > 0) {
      const bytes = this.outputQueue.popBytes(Math.min(visible, maxBytes))
      this.outputTaken += bytes.length
      this.consumeVisible(bytes.length)
      const signals = this.drainIngress()
      return { kind: "data", bytes, signals }
    }
    if (!this.masterOpen || (this.hadSlave && this.slaveHolds === 0)) return { kind: "eio" }
    return { kind: "would-block" }
  }

  private consumeVisible(count: number): void {
    if (!this.stopped) return
    this.stopped.visible -= count
    this.stopped.mark.size -= count
  }

  /** Poll is conservative. A specific write may start with a suppressed CR. */
  canWriteSlave(firstByte?: number): boolean {
    if (!this.masterOpen || this.stopped) return false
    const need =
      firstByte === undefined ? this.minOutputFree : this.neededSlaveWriteSpace(firstByte)
    return this.outputQueue.space >= need
  }

  /** Whether a slave read returns at once also when nothing is typed. */
  get slaveReadsNeverWait(): boolean {
    return !this.isCanonical && this.vmin === 0 && this.vtime === 0
  }

  /**
   * The longest slave write certain to go in whole now; a longer one may still fit. Without a
   * master every write fails at once, whatever its length.
   */
  get slaveWriteRoom(): number {
    if (!this.masterOpen) return ANY_WRITE_LENGTH
    if (this.stopped) return 0
    const expansion = (this.termios.oflag & TermiosOFlag.OPOST) === 0 ? 1 : MAX_OUTPUT_EXPANSION
    return Math.floor(this.outputQueue.space / expansion)
  }

  /** Whether a write of `count` bytes goes in whole now, or fails at once. */
  takesWhole(role: TtyRole, count: number): boolean {
    if (role === TtyRole.SLAVE) return this.slaveWriteRoom >= count
    return !this.masterOpen || this.masterIngress.space >= count
  }

  /** Slave write: transforms through OPOST/ONOCR/OCRNL/ONLCR/ONLRET without tearing CRLF. */
  writeSlave(bytes: Uint8Array): number {
    if (!this.masterOpen) return -1
    if (bytes.byteLength === 0) return 0
    if (this.stopped) return 0
    if ((this.termios.oflag & TermiosOFlag.OPOST) === 0) {
      return this.outputQueue.pushSlice(bytes, 0, bytes.byteLength)
    }
    let consumed = 0
    for (let i = 0; i < bytes.byteLength; i++) {
      const b = bytes[i]!
      if (!this.canWriteSlave(b)) break
      this.emitOutputByteUnchecked(b)
      consumed++
    }
    return consumed
  }

  /** Compute the free space required in `outputQueue` for the first byte of `bytes`. */
  neededSlaveWriteSpace(firstByte: number): number {
    return this.outputExpandedLength(firstByte)
  }

  /**
   * Slave read implementing canonical record/EOF ordering and all 4 raw VMIN/VTIME modes.
   * Zero-length reads return 0 strictly before inspecting or popping any queued EOF record. A
   * hung-up slave, whose master closed, reads end-of-file, as Linux's hung_up_tty_read does.
   */
  readSlave(maxBytes: number, timerExpired = false, nonBlock = false): TtyReadOutcome {
    if (maxBytes === 0 || !this.masterOpen) return { kind: "data", bytes: EMPTY_BYTES, signals: [] }
    if (this.isCanonical) return this.readSlaveCanonical(maxBytes)
    return this.readSlaveRaw(maxBytes, timerExpired, nonBlock)
  }

  /** The predicate and completion of a blocking read, including one detached from its lane. */
  parkedSlaveReady(maxBytes: number, timerExpired: boolean): boolean {
    if (!this.masterOpen) return true
    if (this.isCanonical) return this.readableCount > 0
    if (timerExpired) return this.readableBytes > 0 || this.vmin === 0
    if (this.vmin === 0) return this.readableBytes > 0 || this.vtime === 0
    return this.readableBytes >= Math.min(maxBytes, this.vmin)
  }

  readParkedSlave(maxBytes: number, timerExpired: boolean, nonBlock = false): TtyReadOutcome {
    if (!this.masterOpen) return this.readHungUpSlave(maxBytes)
    return this.readSlave(maxBytes, timerExpired, nonBlock)
  }

  /**
   * A slave read parked when the master closed returns the bytes it was waiting on more of, or
   * EIO with none, as Linux's n_tty_read does once the other side closes.
   */
  readHungUpSlave(maxBytes: number): TtyReadOutcome {
    if (this.isCanonical) {
      return this.readableCount > 0 ? this.readSlaveCanonical(maxBytes) : { kind: "eio" }
    }
    if (this.readableBytes === 0) return { kind: "eio" }
    return { kind: "data", bytes: this.popRawBytes(maxBytes), signals: [] }
  }

  /** Strict ingress-order discipline drain. Stops at the first byte that cannot commit. */
  drainIngress(): number[] {
    const signals: number[] = []
    if (!this.isCanonical && this.canonLine.length > 0) {
      this.drainCanonLineToRaw()
      if (this.canonLine.length > 0) return signals
    }
    if (this.masterIngress.size === 0) return signals
    // Only a stopped terminal carries pending echo across drains. Running
    // drains protect all earlier output, even after a blocked operation.
    const mark = this.stopped?.mark ?? this.outputMark()
    while (this.masterIngress.size > 0) {
      const raw = this.masterIngress.peek()
      const step = this.tryCommitIngressByte(raw, mark)
      if (!step.committed) break
      this.masterIngress.popByte()
      if (this.outputQueue.size - mark.size >= ECHO_COMMIT_BYTES) this.commitEcho(mark)
      if (step.signal !== NO_SIGNAL) signals.push(step.signal)
    }
    return signals
  }

  private readSlaveCanonical(maxBytes: number): TtyReadOutcome {
    if (this.readableCount === 0) return { kind: "would-block" }
    const head = this.records[this.recordHead]!
    if (head.kind === "eof") {
      this.popRecord()
      const signals = this.drainIngress()
      return { kind: "data", bytes: EMPTY_BYTES, signals }
    }
    const avail = head.end - head.offset
    const take = Math.min(maxBytes, avail)
    const out = head.bytes.slice(head.offset, head.offset + take)
    head.offset += take
    this.readableBytes -= take
    if (head.offset >= head.end) this.popRecord()
    const signals = this.drainIngress()
    return { kind: "data", bytes: out, signals }
  }

  private readSlaveRaw(maxBytes: number, timerExpired: boolean, nonBlock: boolean): TtyReadOutcome {
    const vmin = this.vmin
    const target = Math.min(maxBytes, vmin)

    if (this.readableBytes === 0) {
      // Also without blocking, as in Linux's n_tty_read: `EAGAIN` is only for a read that would wait.
      if (this.slaveReadsNeverWait || (vmin === 0 && timerExpired)) {
        return { kind: "data", bytes: EMPTY_BYTES, signals: [] }
      }
      return { kind: "would-block" }
    }

    const satisfied = nonBlock || timerExpired || vmin === 0 || this.readableBytes >= target
    if (!satisfied) return { kind: "would-block" }

    const bytes = this.popRawBytes(maxBytes)
    const signals = this.drainIngress()
    return { kind: "data", bytes, signals }
  }

  private popRawBytes(maxBytes: number): Uint8Array {
    const limit = Math.min(maxBytes, this.readableBytes)
    const out = new Uint8Array(limit)
    let copied = 0
    while (copied < limit && this.readableCount > 0) {
      const head = this.records[this.recordHead]!
      if (head.kind === "eof") {
        this.popRecord()
        continue
      }
      const avail = head.end - head.offset
      const take = Math.min(limit - copied, avail)
      out.set(head.bytes.subarray(head.offset, head.offset + take), copied)
      head.offset += take
      copied += take
      this.readableBytes -= take
      if (head.offset >= head.end) this.popRecord()
    }
    return copied === limit ? out : out.subarray(0, copied)
  }

  private outputMark(): OutputMark {
    return { size: this.outputQueue.size, column: this.outputCol, origin: this.canonStartCol }
  }

  private commitEcho(mark: OutputMark): void {
    mark.size = this.outputQueue.size
    mark.column = this.outputCol
    mark.origin = this.canonStartCol
  }

  private restoreOutput(mark: OutputMark): void {
    this.outputQueue.undoPushes(mark.size)
    this.outputCol = mark.column
    this.canonStartCol = mark.origin
  }

  private restartOutput(mark: OutputMark): void {
    if (!this.stopped) return
    this.stopped = undefined
    this.commitEcho(mark)
  }

  private consumeFlowKey(input: number, mark: OutputMark): boolean {
    if (input === POSIX_VDISABLE) return false
    if (input === this.termios.cc[TermiosCC.VSTART]) {
      this.restartOutput(mark)
      return true
    }
    if (input !== this.termios.cc[TermiosCC.VSTOP]) return false
    this.stopped ??= { visible: mark.size, mark, suppressed: false }
    return true
  }

  private tryCommitIngressByte(
    raw: number,
    mark: OutputMark,
  ): {
    readonly committed: boolean
    readonly signal: number
  } {
    const iflag = this.termios.iflag
    const input = (iflag & TermiosIFlag.ISTRIP) !== 0 ? raw & 0x7f : raw
    if (this.literalNext) {
      const committed = this.tryCanonOrdinary(
        input,
        (this.termios.lflag & TermiosLFlag.ECHO) !== 0,
        mark,
      )
      if (committed) this.literalNext = false
      return { committed, signal: NO_SIGNAL }
    }
    if ((iflag & TermiosIFlag.IXON) !== 0 && this.consumeFlowKey(input, mark))
      return { committed: true, signal: NO_SIGNAL }

    let b = input
    if (b === Ascii.CR && (iflag & TermiosIFlag.IGNCR) !== 0) {
      if ((iflag & TermiosIFlag.IXANY) !== 0) this.restartOutput(mark)
      return { committed: true, signal: NO_SIGNAL }
    }
    if (b === Ascii.CR && (iflag & TermiosIFlag.ICRNL) !== 0) b = Ascii.LF
    else if (b === Ascii.LF && (iflag & TermiosIFlag.INLCR) !== 0) b = Ascii.CR

    // Resolve mapped signals before IXANY can protect the held echo.
    if ((this.termios.lflag & TermiosLFlag.ISIG) !== 0) {
      const sig = this.matchSignalByte(b)
      if (sig !== NO_SIGNAL) return this.tryCommitSignalByte(b, sig, mark)
    }
    if ((iflag & TermiosIFlag.IXANY) !== 0) this.restartOutput(mark)
    if (this.isCanonical) {
      return { committed: this.tryCommitCanonByte(b, mark), signal: NO_SIGNAL }
    }
    return { committed: this.tryCommitRawByte(b, input), signal: NO_SIGNAL }
  }

  private matchSignalByte(b: number): number {
    if (b === POSIX_VDISABLE) return NO_SIGNAL
    if (b === this.termios.cc[TermiosCC.VINTR]) return Signal.SIGINT
    if (b === this.termios.cc[TermiosCC.VQUIT]) return Signal.SIGQUIT
    if (b === this.termios.cc[TermiosCC.VSUSP]) return Signal.SIGTSTP
    return NO_SIGNAL
  }

  private tryCommitSignalByte(
    b: number,
    signal: number,
    mark: OutputMark,
  ): { readonly committed: boolean; readonly signal: number } {
    const echo = (this.termios.lflag & TermiosLFlag.ECHO) !== 0
    const flush = (this.termios.lflag & TermiosLFlag.NOFLSH) === 0
    const caret = this.echoAsCaret(b, b === Ascii.LF)
    // A signal can reclaim pending echo only if it fits at the restored
    // cursor. Otherwise the preceding bytes must remain intact for the reader.
    const size = flush ? mark.size : this.outputQueue.size
    const column = flush ? mark.column : this.outputCol
    if (echo && this.echoByteLength(b, caret, column) > this.outputQueue.capacity - size) {
      // Release intact output so the master can make room for the retry.
      this.restartOutput(mark)
      return { committed: false, signal: NO_SIGNAL }
    }
    if (flush) {
      this.restoreOutput(mark)
      this.truncateEdit(0)
      this.clearReadable()
    }
    this.restartOutput(mark)
    if (echo) this.emitEchoUnchecked(b, caret)
    return { committed: true, signal }
  }

  // Waiting for space in held echo could strand START behind the blocked key.
  // Drop only complete feedback operations until restart, never the input.
  private suppressStoppedEcho(): boolean {
    if (!this.stopped) return false
    this.stopped.suppressed = true
    return true
  }

  private tryCommitCanonByte(b: number, mark: OutputMark): boolean {
    const lflag = this.termios.lflag
    const enabled = (lflag & TermiosLFlag.ECHO) !== 0
    const echo = enabled && !this.stopped?.suppressed
    const extended = b !== POSIX_VDISABLE && (lflag & TermiosLFlag.IEXTEN) !== 0
    const verase = this.termios.cc[TermiosCC.VERASE] ?? POSIX_VDISABLE
    const vkill = this.termios.cc[TermiosCC.VKILL] ?? POSIX_VDISABLE
    const veof = this.termios.cc[TermiosCC.VEOF] ?? POSIX_VDISABLE
    const veol = this.termios.cc[TermiosCC.VEOL] ?? POSIX_VDISABLE

    if (verase !== POSIX_VDISABLE && b === verase) {
      return this.tryCanonErase(verase, echo)
    }
    // VKILL enters the Linux eraser even with IEXTEN clear. A shared key
    // then selects word erase, unless VERASE already matched above.
    const kill = vkill !== POSIX_VDISABLE && b === vkill
    if ((extended || kill) && b === this.termios.cc[TermiosCC.VWERASE]) {
      return this.tryCanonErase(b, echo, true)
    }
    if (kill) {
      return this.tryCanonKill(b, echo)
    }
    if (extended && b === this.termios.cc[TermiosCC.VLNEXT]) {
      return this.tryCanonQuote(echo && (lflag & TermiosLFlag.ECHOCTL) !== 0)
    }
    if (extended && enabled && b === this.termios.cc[TermiosCC.VREPRINT]) {
      return !echo || this.tryCanonReprint(b) || this.suppressStoppedEcho()
    }
    if (veof !== POSIX_VDISABLE && b === veof) {
      return this.tryCanonEof()
    }
    if (b === Ascii.LF || (veol !== POSIX_VDISABLE && b === veol)) {
      const echoNl = echo || (b === Ascii.LF && (lflag & TermiosLFlag.ECHONL) !== 0)
      return this.tryCanonTerminator(b, echoNl)
    }
    return this.tryCanonOrdinary(b, echo, mark)
  }

  private tryCanonQuote(showMarker: boolean): boolean {
    if (showMarker) {
      if (this.outputQueue.space >= 2) {
        this.emitOutputByteUnchecked(Ascii.CARET)
        this.emitOutputByteUnchecked(Ascii.BS)
      } else if (!this.suppressStoppedEcho()) return false
    }
    this.literalNext = true
    return true
  }

  private tryCanonReprint(key: number): boolean {
    // Without CR suppression every byte needs at least one slot. Even a
    // maximum edit expanded entirely to caret pairs fits in the empty ring.
    if (
      (this.termios.oflag & TermiosOFlag.ONOCR) === 0 &&
      this.outputQueue.space < this.canonLine.length + 2
    )
      return false

    // Reuse the position-dependent output rules. No reader can see the tail
    // until this turn commits, so a failed attempt needs no copy of the line.
    const mark = this.outputMark()
    if (this.echoReprint(key)) return true
    this.restoreOutput(mark)
    return false
  }

  private echoReprint(key: number): boolean {
    if (!this.tryEchoByte(key, key === Ascii.LF) || !this.tryEchoByte(Ascii.LF)) return false
    let run = 0
    for (let i = 0; i < this.canonLine.length; i++) {
      const b = this.canonLine[i]!
      const before = this.outputQueue.size
      if (!this.tryEchoByte(b, b === Ascii.LF)) return false
      if (this.outputQueue.size !== before) continue
      // A suppressed CR leaves the cursor at zero. Repeating it has no effect.
      while (run < this.crEnds.length && this.crEnds[run]! <= i) run++
      i = (this.crEnds[run] ?? this.canonLine.length) - 1
    }
    return true
  }

  private tryCanonErase(key: number, echo: boolean, word = false): boolean {
    const start = this.eraseStart(word)
    if (start === this.canonLine.length) return true
    if (echo) {
      // Linux visually erases words even with ECHOE clear.
      const visual = word || (this.termios.lflag & TermiosLFlag.ECHOE) !== 0
      const committed = visual ? this.tryVisualErase(start) : this.tryEchoByte(key)
      if (!committed && !this.suppressStoppedEcho()) return false
    }
    this.truncateEdit(start)
    return true
  }

  private eraseStart(word: boolean): number {
    let start = this.canonLine.length
    let inWord = false
    for (let i = start - 1; i >= 0; i--) {
      const b = this.canonLine[i]!
      // Leading continuation bytes without a preceding byte stay intact.
      if (this.isContinuation(b)) continue
      if (!word) return i
      if (isWordByte(b)) inWord = true
      else if (inWord) break
      start = i
    }
    return start
  }

  private eraseEchoFits(start: number): boolean {
    // A tab needs at most eight bytes, a displayed control at most six.
    let room = this.outputQueue.space
    if (room >= (this.canonLine.length - start) * TAB_STOP) return true
    for (let i = this.canonLine.length - 1; i >= start; i--) {
      room -= this.eraseEchoBytes(i)
      if (room < 0) return false
    }
    return true
  }

  private tryVisualErase(start: number): boolean {
    if (!this.eraseEchoFits(start)) return false
    for (let i = this.canonLine.length - 1; i >= start; i--) {
      const bytes = this.eraseEchoBytes(i)
      if (this.canonLine[i] === Ascii.TAB) {
        this.emitTabEraseUnchecked(bytes)
        continue
      }
      for (let n = 0; n < bytes; n += ERASE_COLUMN.length) this.emitSequenceUnchecked(ERASE_COLUMN)
    }
    return true
  }

  private emitTabEraseUnchecked(width: number): void {
    for (let i = 0; i < width; i++) this.outputQueue.pushByte(Ascii.BS)
    this.outputCol = Math.max(0, this.outputCol - width)
  }

  private eraseEchoBytes(index: number): number {
    const b = this.canonLine[index]!
    if (b === Ascii.TAB) return this.erasedTabWidth(index)
    return this.echoColumns(b) * ERASE_COLUMN.length
  }

  // A prior tab aligned the cursor. Only the first tab needs the prompt's column.
  // Recount the retained prefix under the flags in effect at erase time.
  private erasedTabWidth(start: number): number {
    let columns = 0
    for (let i = start - 1; i >= 0; i--) {
      const byte = this.canonLine[i]!
      if (byte === Ascii.TAB) return tabWidth(columns)
      columns += this.echoColumns(byte)
    }
    return tabWidth(this.canonStartCol + columns)
  }

  private echoColumns(b: number): number {
    if (b === Ascii.LF || isEchoControl(b))
      return (this.termios.lflag & TermiosLFlag.ECHOCTL) !== 0 ? 2 : 0
    return this.isContinuation(b) ? 0 : 1
  }

  private tryCanonKill(key: number, echo: boolean): boolean {
    if (this.canonLine.length === 0) return true
    if (echo) {
      // LF expansion is independent of the column after the key.
      const newline = (this.termios.lflag & TermiosLFlag.ECHOK) !== 0
      const reserve = newline ? this.outputExpandedLength(Ascii.LF) : 0
      const sent = this.tryEchoByte(key, key === Ascii.LF, false, reserve)
      if (!sent && !this.suppressStoppedEcho()) return false
      if (sent && newline) this.emitOutputByteUnchecked(Ascii.LF)
    }
    this.truncateEdit(0)
    return true
  }

  private tryCanonEof(): boolean {
    if (this.readableCount >= TTY_MAX_CANON_RECORDS) return false
    if (this.canonLine.length === 0) {
      this.pushRecord({ kind: "eof" })
      return true
    }
    if (this.readableBytes + this.canonLine.length > TTY_READABLE_CAP) return false
    const bytes = new Uint8Array(this.canonLine)
    this.truncateEdit(0)
    this.pushRecord({ kind: "line", bytes, offset: 0, end: bytes.byteLength })
    return true
  }

  private tryCanonTerminator(b: number, echoNl: boolean): boolean {
    if (
      this.readableCount >= TTY_MAX_CANON_RECORDS ||
      this.readableBytes + this.canonLine.length + 1 > TTY_READABLE_CAP
    ) {
      return false
    }
    if (echoNl && !this.stopped?.suppressed) {
      if (this.outputExpandedLength(b) <= this.outputQueue.space) this.emitOutputByteUnchecked(b)
      else if (!this.suppressStoppedEcho()) return false
    }
    this.canonLine.push(b)
    const bytes = new Uint8Array(this.canonLine)
    this.truncateEdit(0)
    this.pushRecord({ kind: "line", bytes, offset: 0, end: bytes.byteLength })
    return true
  }

  private tryCanonOrdinary(b: number, echo: boolean, mark: OutputMark): boolean {
    if (this.canonLine.length >= TTY_MAX_CANON_LINE - 1) {
      if ((this.termios.iflag & TermiosIFlag.IMAXBEL) !== 0 && !this.stopped?.suppressed) {
        if (this.outputQueue.space < 1) return this.suppressStoppedEcho()
        this.emitOutputByteUnchecked(Ascii.BEL)
        // The overflow bell is terminal output, so protect it and its prefix.
        this.commitEcho(mark)
      }
      return true
    }
    if (echo && !this.tryDataEcho(b, b === Ascii.LF, this.canonLine.length === 0)) return false
    if (b !== Ascii.CR && this.canonLine.at(-1) === Ascii.CR)
      this.crEnds.push(this.canonLine.length)
    this.canonLine.push(b)
    return true
  }

  private truncateEdit(length: number): void {
    this.canonLine.length = length
    while (this.crEnds.length && this.crEnds.at(-1)! >= length) this.crEnds.pop()
  }

  private tryCommitRawByte(b: number, input: number): boolean {
    if (this.readableBytes >= TTY_READABLE_CAP) return false
    const canAppendTail = this.canAppendRawTail()
    if (!canAppendTail && this.readableCount >= TTY_MAX_CANON_RECORDS) return false
    const echo = (this.termios.lflag & TermiosLFlag.ECHO) !== 0
    // Linux echoes a literal LF as ^J under ECHOCTL, but ICRNL produces a line break.
    if (echo && !this.tryDataEcho(b, input === Ascii.LF, false)) return false
    this.appendRawByte(b)
    return true
  }

  private canAppendRawTail(): boolean {
    if (this.readableCount === 0) return false
    const tail = this.records[this.records.length - 1]!
    return tail.kind === "line" && tail.end < tail.bytes.byteLength
  }

  private appendRawByte(b: number): void {
    const tail = this.readableCount > 0 ? this.records[this.records.length - 1] : undefined
    if (tail && tail.kind === "line" && tail.end < tail.bytes.byteLength) {
      tail.bytes[tail.end++] = b
      this.readableBytes++
      this._inputEpoch++
      return
    }
    const buf = new Uint8Array(RAW_CHUNK_BYTES)
    buf[0] = b
    this.pushRecord({ kind: "line", bytes: buf, offset: 0, end: 1 })
  }

  /** Remove canonical-only EOF records when switching to raw mode, preserving all byte order. */
  private stripEofRecords(): void {
    if (this.readableCount === 0) return
    const kept: ReadableRecord[] = []
    for (let i = this.recordHead; i < this.records.length; i++) {
      const rec = this.records[i]!
      if (rec.kind === "line") kept.push(rec)
    }
    this.records = kept
    this.recordHead = 0
  }

  /** Move pending canonical edit bytes into readable records without dropping or overtaking bytes. */
  private drainCanonLineToRaw(): void {
    const free = TTY_READABLE_CAP - this.readableBytes
    if (free <= 0 || this.canonLine.length === 0) return
    const take = Math.min(free, this.canonLine.length)
    const bytes = new Uint8Array(this.canonLine.slice(0, take))
    const tail = this.readableCount > 0 ? this.records[this.records.length - 1] : undefined
    if (this.readableCount >= TTY_MAX_CANON_RECORDS) {
      if (tail?.kind !== "line") return
      const existing = tail.end - tail.offset
      const merged = new Uint8Array(existing + bytes.byteLength)
      merged.set(tail.bytes.subarray(tail.offset, tail.end), 0)
      merged.set(bytes, existing)
      tail.bytes = merged
      tail.offset = 0
      tail.end = merged.byteLength
      this.readableBytes += bytes.byteLength
      this._inputEpoch++
    } else {
      this.pushRecord({ kind: "line", bytes, offset: 0, end: bytes.byteLength })
    }
    this.canonLine.splice(0, take)
    let kept = 0
    for (const end of this.crEnds) {
      if (end > take) this.crEnds[kept++] = end - take
    }
    this.crEnds.length = kept
  }

  private tryDataEcho(b: number, literalLf: boolean, startsLine: boolean): boolean {
    if (this.stopped?.suppressed) return true
    return this.tryEchoByte(b, literalLf, startsLine) || this.suppressStoppedEcho()
  }

  private tryEchoByte(b: number, literalLf = false, startsLine = false, reserve = 0): boolean {
    const caret = this.echoAsCaret(b, literalLf)
    const needed = this.echoByteLength(b, caret, this.outputCol)
    if (this.outputQueue.space < needed + reserve) return false
    // Capture only on commit, before the first echo can move the cursor.
    if (startsLine) this.canonStartCol = this.outputCol
    this.emitEchoUnchecked(b, caret)
    return true
  }

  private echoAsCaret(b: number, literalLf: boolean): boolean {
    return (this.termios.lflag & TermiosLFlag.ECHOCTL) !== 0 && (literalLf || isEchoControl(b))
  }

  private echoByteLength(b: number, caret: boolean, column: number): number {
    return caret ? 2 : this.outputExpandedLength(b, column)
  }

  private emitEchoUnchecked(b: number, caret: boolean): void {
    if (caret) {
      // Linux advances both caret columns even with OPOST disabled.
      this.outputQueue.pushByte(Ascii.CARET)
      this.outputQueue.pushByte(b ^ CARET_TOGGLE)
      this.outputCol += 2
      return
    }
    this.emitOutputByteUnchecked(b)
  }

  private isContinuation(b: number): boolean {
    return (
      (b & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION_TAG &&
      (this.termios.iflag & TermiosIFlag.IUTF8) !== 0
    )
  }

  private nextOutputColumn(b: number, col: number): number {
    if (b === Ascii.TAB) return col + tabWidth(col)
    if (b < Ascii.SPACE || b === Ascii.DEL || this.isContinuation(b)) return col
    return col + 1
  }

  private emitSequenceUnchecked(seq: Uint8Array): void {
    for (let i = 0; i < seq.byteLength; i++) this.emitOutputByteUnchecked(seq[i]!)
  }

  private outputExpandedLength(b: number, column = this.outputCol): number {
    const oflag = this.termios.oflag
    if ((oflag & TermiosOFlag.OPOST) === 0) return 1
    if (b === Ascii.LF && (oflag & TermiosOFlag.ONLCR) !== 0) return 2
    if (b === Ascii.CR && (oflag & TermiosOFlag.ONOCR) !== 0 && column === 0) return 0
    return 1
  }

  private returnToMargin(): void {
    this.outputCol = 0
    this.canonStartCol = 0
  }

  private emitOutputByteUnchecked(b: number): void {
    const oflag = this.termios.oflag
    if ((oflag & TermiosOFlag.OPOST) === 0) {
      this.outputQueue.pushByte(b)
      return
    }
    if (b === Ascii.LF) {
      if ((oflag & TermiosOFlag.ONLCR) !== 0) {
        this.outputQueue.pushByte(Ascii.CR)
        this.outputQueue.pushByte(Ascii.LF)
        this.returnToMargin()
        return
      }
      this.outputQueue.pushByte(Ascii.LF)
      if ((oflag & TermiosOFlag.ONLRET) !== 0) this.outputCol = 0
      this.canonStartCol = this.outputCol
      return
    }
    if (b === Ascii.CR) {
      if ((oflag & TermiosOFlag.ONOCR) !== 0 && this.outputCol === 0) return
      if ((oflag & TermiosOFlag.OCRNL) !== 0) {
        this.outputQueue.pushByte(Ascii.LF)
        if ((oflag & TermiosOFlag.ONLRET) !== 0) this.returnToMargin()
        return
      }
      this.outputQueue.pushByte(Ascii.CR)
      this.returnToMargin()
      return
    }
    if (b === Ascii.BS) {
      this.outputQueue.pushByte(Ascii.BS)
      if (this.outputCol > 0) this.outputCol--
      return
    }
    this.outputQueue.pushByte(b)
    this.outputCol = this.nextOutputColumn(b, this.outputCol)
  }

  private pushRecord(rec: ReadableRecord): void {
    this.records.push(rec)
    this._inputEpoch++
    if (rec.kind === "line") this.readableBytes += rec.end - rec.offset
  }

  private popRecord(): void {
    this.recordHead++
    if (this.recordHead >= this.records.length) {
      this.records = []
      this.recordHead = 0
      return
    }
    if (this.recordHead >= 256 && this.recordHead * 2 >= this.records.length) {
      this.records = this.records.slice(this.recordHead)
      this.recordHead = 0
    }
  }

  private clearReadable(): void {
    this.records = []
    this.recordHead = 0
    this.readableBytes = 0
  }
}
