/** The rules on shared words behind the interface of main's `TtyDiscipline`, so that the same tests run on both. */
import {
  cloneTermios, createDefaultTermios, decodeTermios, encodeTermios, TERMIOS_BYTES, type Termios, TTY_MASTER_INGRESS_CAP, TTY_MAX_CANON_LINE, TTY_MAX_CANON_RECORDS,
  TTY_OUTPUT_CAP, TTY_READABLE_CAP, TtyRole, type TtyWinsize,
} from "../../../packages/waffle/proc/tty/table.js"
import { L, Line, NOTHING, ringBytes, type RingSizes, type Store } from "../kernel/line.ts"
import { Cc, Oflag, TermiosWord } from "../kernel/termios.ts"

/** Main's limits. */
const LIKE_MAIN: RingSizes = {
  raw: TTY_MASTER_INGRESS_CAP, read: TTY_READABLE_CAP * 2, out: TTY_OUTPUT_CAP, lines: TTY_MAX_CANON_RECORDS, readable: TTY_READABLE_CAP, line: TTY_MAX_CANON_LINE,
}
const TERMIOS_AT = 32
const WORDS_FROM = 256

/** Notes every change, so that a test can take the unfinished ones back. */
export class Journal implements Store {
  readonly words: Int32Array
  readonly bytes: Uint8Array
  private readonly noted: [at: number, old: number][] = []
  /** Called before each change. A test throws here to stop the update. */
  onSet: (() => void) | undefined
  constructor(shared: SharedArrayBuffer) {
    this.words = new Int32Array(shared)
    this.bytes = new Uint8Array(shared)
  }
  set(at: number, value: number): void {
    this.onSet?.()
    this.noted.push([at, this.words[at]!])
    this.words[at] = value
  }
  savepoint(): void {
    this.onSet?.()
    this.noted.length = 0
  }
  undo(): void {
    for (const [at, old] of this.noted.splice(0).reverse()) this.words[at] = old
  }
}
type Outcome = { kind: "data"; bytes: Uint8Array; signals: number[] } | { kind: "would-block" } | { kind: "eio" }

export class SharedDiscipline {
  readonly journal = new Journal(new SharedArrayBuffer(WORDS_FROM * 4 + ringBytes(LIKE_MAIN)))
  readonly line = new Line(this.journal, 0, TERMIOS_AT, WORDS_FROM * 4, LIKE_MAIN)
  private signals: number[] = []
  private winsize: TtyWinsize = { rows: 24, cols: 80, xpixel: 0, ypixel: 0 }
  masterOpen = true
  hadSlave = false
  slaveHolds = 0
  constructor() {
    this.line.onSignal = (signal) => void this.signals.push(signal)
    this.journal.words.set(encoded(createDefaultTermios()), TERMIOS_AT)
  }
  readonly masterIngress = (() => {
    const waiting = (): number => this.now().waiting
    return { get size() { return waiting() }, get space() { return TTY_MASTER_INGRESS_CAP - waiting() } }
  })()
  private now(): Line {
    return this.line.begin()
  }
  private drained(): number[] {
    this.now().drain()
    return this.signals.splice(0)
  }
  private data(bytes: Uint8Array): Outcome {
    return { kind: "data", bytes, signals: this.drained() }
  }
  get inputEpoch(): number { return this.now().arrived }
  getTermios(): Termios {
    return cloneTermios(decodeTermios(new Uint8Array(this.journal.words.slice(TERMIOS_AT, TERMIOS_AT + TermiosWord.WORDS).buffer)))
  }
  getWinsize(): TtyWinsize { return { ...this.winsize } }
  setWinsize(next: TtyWinsize): boolean {
    const cut = { rows: next.rows & 0xffff, cols: next.cols & 0xffff, xpixel: next.xpixel & 0xffff, ypixel: next.ypixel & 0xffff }
    const changed = JSON.stringify(cut) !== JSON.stringify(this.winsize)
    this.winsize = cut
    return changed
  }
  get isCanonical(): boolean { return this.now().isLineMode }
  get readableCount(): number { return this.now().finishedLines }
  get pendingOutputBytes(): number { return this.now().visible }
  get fionreadBytes(): number { return this.now().readable }
  setTermiosNow(next: Termios): readonly number[] {
    this.now().setTermios(encoded(next))
    return this.drained()
  }
  flush(selector: number): readonly number[] {
    this.now().flush(selector)
    return this.drained()
  }
  onMasterClose(): void {
    this.masterOpen = false
    this.now().close()
  }
  discardSlaveInput(): void { this.now().discard() }
  clearAll(): void {
    this.now().flush(2)
    this.onMasterClose()
    this.discardSlaveInput()
    this.now().flush(2)
    this.masterOpen = true
  }
  slaveReadiness() {
    const line = this.now()
    return { readable: !this.masterOpen || line.hasInput, writable: this.masterOpen && line.canWrite, hangup: !this.masterOpen, nbytes: line.readable }
  }
  private get slaveGone(): boolean { return this.hadSlave && this.slaveHolds === 0 }
  masterReadiness() {
    const { visible } = this.now()
    return { readable: visible > 0 || !this.masterOpen || this.slaveGone, writable: this.masterOpen && this.masterIngress.space > 0, hangup: !this.masterOpen || this.slaveGone, nbytes: visible }
  }
  writeMaster(bytes: Uint8Array) {
    if (!this.masterOpen) return { consumed: 0, signals: [] }
    let consumed = 0
    const signals: number[] = []
    while (consumed < bytes.length) {
      const added = this.line.type(bytes, consumed)
      if (added === 0) break
      consumed += added
      signals.push(...this.drained())
    }
    return { consumed, signals }
  }
  readMaster(max: number): Outcome {
    if (max === 0) return { kind: "data", bytes: new Uint8Array(0), signals: [] }
    const into = new Uint8Array(max)
    const count = this.line.takeOutput(into)
    if (count > 0) return this.data(into.slice(0, count))
    return { kind: !this.masterOpen || this.slaveGone ? "eio" : "would-block" }
  }
  canWriteSlave(first?: number): boolean {
    const line = this.now()
    if (!this.masterOpen || line.isStopped) return false
    return first === undefined ? line.canWrite : line.room >= this.neededSlaveWriteSpace(first)
  }
  get slaveReadsNeverWait(): boolean {
    const line = this.now()
    return !line.isLineMode && line.key(Cc.MIN) === 0 && line.key(Cc.TIME) === 0
  }
  get slaveWriteRoom(): number {
    if (!this.masterOpen) return 0xffffffff
    const line = this.now()
    return line.isStopped ? 0 : Math.floor(line.room / (this.journal.words[TERMIOS_AT + TermiosWord.OFLAG]! & Oflag.OPOST ? 2 : 1))
  }
  takesWhole(role: TtyRole, count: number): boolean {
    return role === TtyRole.SLAVE ? this.slaveWriteRoom >= count : !this.masterOpen || this.masterIngress.space >= count
  }
  writeSlave(bytes: Uint8Array): number {
    return this.masterOpen ? this.now().write(bytes) : -1
  }
  neededSlaveWriteSpace(first: number): number {
    return this.now().outputLength(first, this.journal.words[L.Column]!)
  }
  readSlave(max: number, expired = false, nonblocking = false): Outcome {
    if (max === 0 || !this.masterOpen) return { kind: "data", bytes: new Uint8Array(0), signals: [] }
    const into = new Uint8Array(max)
    const count = this.now().read(into, expired, nonblocking)
    return count === NOTHING ? { kind: "would-block" } : this.data(into.slice(0, count))
  }
  readHungUpSlave(max: number): Outcome {
    const into = new Uint8Array(max)
    const count = this.now().readLast(into)
    return count === NOTHING ? { kind: "eio" } : { kind: "data", bytes: into.slice(0, count), signals: [] }
  }
}
function encoded(termios: Termios): Int32Array {
  const bytes = new Uint8Array(TERMIOS_BYTES)
  encodeTermios(termios, bytes)
  return new Int32Array(bytes.buffer)
}
