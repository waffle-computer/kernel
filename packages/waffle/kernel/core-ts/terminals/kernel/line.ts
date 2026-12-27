/**
 * The rules of a terminal: line editing, echo, signals from keys, output changes. They are those of
 * `packages/waffle/proc/tty/discipline.ts`, but all state is in shared words and shared bytes, so any
 * Worker and the page can run them. The caller holds the kernel's lock.
 *
 * Two words change without the lock: the page alone adds typed bytes and moves `RawHead`, and whoever
 * reads the output moves `OutTail` with a compare-and-swap.
 */
import { Cc, CC_BYTE, DISABLED, Flush, Iflag, Lflag, Oflag, TermiosWord } from "./termios.ts"

/** The part of a terminal's row that belongs to the rules. The first words change only under the lock. */
export enum L {
  RawTail = 0,
  OutHead = 1,
  /** Finished input is between `ReadTail` and `ReadHead`, the line that is being typed after it. */
  ReadTail = 2,
  ReadHead = 3,
  EditHead = 4,
  /** Where finished lines end. An empty one is an end of file. Only used in line mode. */
  LineTail = 5,
  LineHead = 6,
  /** The cursor's column, and where the typed line began. */
  Column = 7,
  Origin = 8,
  Flow = 9,
  /** What can be seen ends here while the output is stopped. */
  StopAt = 10,
  /** Echo after this mark can still be taken back by a signal key. */
  MarkAt = 11,
  MarkColumn = 12,
  MarkOrigin = 13,
  /** The next key is taken as it is. */
  Literal = 14,
  /** Counts arrivals of input. */
  Arrived = 15,
  STATE_WORDS = 16,

  RawHead = 16,
  OutTail = 17,
  /** Output up to here may be read. It follows from the words above, and is written after each of their updates. */
  Shown = 18,
  /** `RawTail` after each update that counts. The page may type over the keys before it, which no undo brings back any more. */
  Taken = 19,
  WORDS = 20,
}
export enum Flow {
  RUNNING = 0,
  STOPPED = 1,
  /** Stopped, and there was no room to keep the echo. */
  MUTED = 2,
  /** The same two, but a program has stopped it with `tcflow`. No key starts it again, only that program. */
  HELD = 3,
  HELD_MUTED = 4,
}
/** Sizes of the rings, each a power of two. */
export interface RingSizes {
  readonly raw: number
  readonly read: number
  readonly out: number
  /** In lines. */
  readonly lines: number
  /** How much finished input there may be, and the longest typed line. Together at most `read`. */
  readonly readable: number
  readonly line: number
}
/** One terminal fits in one block of 64 KiB. */
export const RINGS: RingSizes = { raw: 8192, read: 16384, out: 32768, lines: 1024, readable: 12288, line: 4096 }
export const ringBytes = ({ raw, read, out, lines }: RingSizes): number => lines * Int32Array.BYTES_PER_ELEMENT + raw + read + out

/** How the rules change shared memory. */
export interface Store {
  readonly words: Int32Array
  readonly bytes: Uint8Array
  /** Changes a word, and can take it back until the next `savepoint`. */
  set(at: number, value: number): void
  savepoint(): void
}
export enum KeySignal {
  NONE = 0,
  INT = 2,
  QUIT = 3,
  TSTP = 20,
}
/** What `read` answers when there is nothing to give yet. */
export const NOTHING = -1

enum Ascii {
  BEL = 0x07,
  BS = 0x08,
  TAB = 0x09,
  LF = 0x0a,
  CR = 0x0d,
  SPACE = 0x20,
  CARET = 0x5e,
  UNDERSCORE = 0x5f,
  DEL = 0x7f,
}
const TAB_STOP = 8
/** Finished keys are shown in pieces of this many bytes. */
const ECHO_BYTES = 256
/** Turns a control character into the letter that stands for it, and DEL into `?`. */
const CARET_BIT = 0x40
/** With all of these the kill key takes the line off the screen. */
const WIPES = Lflag.ECHOE | Lflag.ECHOK | Lflag.ECHOKE
const ERASED_COLUMN = 3
const SEVEN_BITS = 0x7f

const tabWidth = (column: number): number => TAB_STOP - (column % TAB_STOP)
const isControl = (byte: number): boolean => byte === Ascii.DEL || (byte < Ascii.SPACE && byte !== Ascii.TAB && byte !== Ascii.LF)
/** As Linux decides it, by the first byte of each character. High bytes are letters except for the two signs of Latin-1. */
function isWordByte(byte: number): boolean {
  const lower = byte | 0x20
  if (byte >= 0xc0) return byte !== 0xd7 && byte !== 0xf7
  return (byte >= 0x30 && byte <= 0x39) || (lower >= 0x61 && lower <= 0x7a && byte < 0x80) || byte === Ascii.UNDERSCORE
}

export class Line {
  /** Called in the same update that takes the key away, so a signal is sent exactly once. */
  onSignal: (signal: KeySignal) => void = () => {}
  /** The state of the running update. */
  private readonly s = new Int32Array(L.STATE_WORDS)
  private iflag = 0
  private oflag = 0
  private lflag = 0
  private draining = false
  private readonly lines: number
  private readonly raw: number
  private readonly read_: number
  private readonly out: number

  /** `row` is where the words of `L` begin, `termios` where the settings do, `base` the first byte of the rings. */
  constructor(private readonly store: Store, private readonly row: number, private readonly termios: number, base: number, private readonly size: RingSizes = RINGS) {
    this.lines = base / Int32Array.BYTES_PER_ELEMENT
    this.raw = base + size.lines * Int32Array.BYTES_PER_ELEMENT
    this.read_ = this.raw + size.raw
    this.out = this.read_ + size.read
  }

  // Updates

  /** Every operation begins here, because another Worker may have changed the terminal since the last one. */
  begin(): this {
    const { s, row, termios, store: { words } } = this
    for (let i = 0; i < L.STATE_WORDS; i++) s[i] = words[row + i]!
    this.iflag = words[termios + TermiosWord.IFLAG]!
    this.oflag = words[termios + TermiosWord.OFLAG]!
    this.lflag = words[termios + TermiosWord.LFLAG]!
    this.draining = false
    return this
  }
  private putState(): void {
    const { s, row, store } = this
    for (let i = 0; i < L.STATE_WORDS; i++) if (s[i] !== store.words[row + i]) store.set(row + i, s[i]!)
  }
  /** What was done so far counts, all of it at once, and new output may be read. */
  save(): void {
    const { row, store } = this
    const { words } = store
    this.putState()
    store.savepoint()
    const shown = this.shownEnd
    if (words[row + L.Shown] !== shown) Atomics.store(words, row + L.Shown, shown)
    const taken = this.s[L.RawTail]!
    if (words[row + L.Taken] !== taken) Atomics.store(words, row + L.Taken, taken)
  }
  private get shownEnd(): number {
    const { s } = this
    if (s[L.Flow] !== Flow.RUNNING) return s[L.StopAt]!
    return this.draining ? s[L.MarkAt]! : s[L.OutHead]!
  }

  // Questions, valid after `begin`

  get isLineMode(): boolean {
    return (this.lflag & Lflag.ICANON) !== 0
  }
  key(which: Cc): number {
    return this.store.bytes[this.termios * Int32Array.BYTES_PER_ELEMENT + CC_BYTE + which]!
  }
  /** Finished input that is not read yet. */
  get readable(): number {
    return (this.s[L.ReadHead]! - this.s[L.ReadTail]!) | 0
  }
  get finishedLines(): number {
    return (this.s[L.LineHead]! - this.s[L.LineTail]!) | 0
  }
  private get tail(): number {
    return Atomics.load(this.store.words, this.row + L.OutTail)
  }
  get room(): number {
    return this.size.out - ((this.s[L.OutHead]! - this.tail) | 0)
  }
  /** Output that can be read now. */
  get visible(): number {
    return (this.shownEnd - this.tail) | 0
  }
  get isStopped(): boolean {
    return this.s[L.Flow] !== Flow.RUNNING
  }
  get arrived(): number {
    return this.s[L.Arrived]!
  }
  /** Typed bytes that the rules have not seen yet. */
  get waiting(): number {
    return (Atomics.load(this.store.words, this.row + L.RawHead) - this.s[L.RawTail]!) | 0
  }
  /** Whether a read would return at once with input. */
  get hasInput(): boolean {
    if (this.isLineMode) return this.finishedLines > 0
    return this.readable >= (this.key(Cc.TIME) > 0 ? 1 : Math.max(1, this.key(Cc.MIN)))
  }
  /** `poll` promises room for any byte. */
  get canWrite(): boolean {
    return !this.isStopped && this.room >= ((this.oflag & (Oflag.OPOST | Oflag.ONLCR)) === (Oflag.OPOST | Oflag.ONLCR) ? 2 : 1)
  }
  get isEmpty(): boolean {
    return this.visible <= 0
  }

  // Input

  /** Adds bytes behind the typed ones. Only one agent may do this: the page, or whoever holds the lock for a program. */
  type(from: Uint8Array, offset = 0): number {
    const { words, bytes } = this.store
    const { raw: size } = this.size
    const head = words[this.row + L.RawHead]!
    const count = Math.min(from.length - offset, size - ((head - Atomics.load(words, this.row + L.Taken)) | 0))
    if (count <= 0) return 0
    const at = head & (size - 1)
    const first = Math.min(count, size - at)
    bytes.set(from.subarray(offset, offset + first), this.raw + at)
    if (first < count) bytes.set(from.subarray(offset + first, offset + count), this.raw)
    Atomics.store(words, this.row + L.RawHead, (head + count) | 0)
    return count
  }
  /** Takes typed bytes in order until one has to wait for room. Answers false when the budget ended it, and there is more. */
  drain(budget = Infinity): boolean {
    const { s, store: { bytes, words } } = this
    if (this.waiting === 0) return true
    if (!this.isStopped) this.mark()
    this.draining = true
    const mask = this.size.raw - 1
    let work = budget
    while (this.waiting > 0 && work > 0) {
      const raw = bytes[this.raw + (s[L.RawTail]! & mask)]!
      const [edited, printed] = [s[L.EditHead]!, s[L.OutHead]!]
      const signal = this.takeKey(raw)
      if (signal === undefined) {
        const before = this.keysBeforeSignal()
        if (before === 0) break
        // They are typed for nobody, because the signal key throws them away.
        s[L.RawTail]! += before
        s[L.Literal] = 0
        continue
      }
      // One key can show a long line anew.
      work -= 1 + Math.max(0, (edited - s[L.EditHead]!) | 0) + (Math.max(0, (s[L.OutHead]! - printed) | 0) >> 2)
      s[L.RawTail]!++
      if (s[L.OutHead]! - s[L.MarkAt]! >= ECHO_BYTES) this.mark()
      if (signal !== KeySignal.NONE) this.signal(signal)
    }
    this.draining = false
    this.save()
    return work > 0 || words[this.row + L.RawHead] === s[L.RawTail]
  }
  /**
   * The first of the typed keys waits for room for its echo. On Linux no key does, so a signal key behind it has to be found
   * here. This many keys are before that one, or 0 if there is none, or if it would not throw them away.
   */
  private keysBeforeSignal(): number {
    const { s, store: { bytes }, lflag } = this
    if ((lflag & (Lflag.ISIG | Lflag.NOFLSH)) !== Lflag.ISIG || !this.takesInput) return 0
    const quotes = this.isLineMode && (lflag & Lflag.IEXTEN) !== 0
    let isQuoted = s[L.Literal] !== 0
    for (let index = 0, end = this.waiting; index < end; index++) {
      const key = this.stripped(bytes[this.raw + ((s[L.RawTail]! + index) & (this.size.raw - 1))]!)
      if (!isQuoted && this.signalOf(key) !== KeySignal.NONE) return index
      isQuoted = !isQuoted && quotes && key !== DISABLED && this.mapped(key) === this.key(Cc.LNEXT)
    }
    return 0
  }
  /** Whether there is room for one more byte of input. */
  private get takesInput(): boolean {
    if (this.isLineMode) return !this.isFull && this.readable + this.typed + 1 <= this.size.readable
    return this.readable < this.size.readable
  }
  private signal(signal: KeySignal): void {
    // The key goes away in the same step that sends the signal.
    this.putState()
    this.onSignal(signal)
    this.save()
  }
  private mark(): void {
    const { s } = this
    s[L.MarkAt] = s[L.OutHead]!
    s[L.MarkColumn] = s[L.Column]!
    s[L.MarkOrigin] = s[L.Origin]!
  }
  private backToMark(): void {
    const { s } = this
    s[L.OutHead] = s[L.MarkAt]!
    s[L.Column] = s[L.MarkColumn]!
    s[L.Origin] = s[L.MarkOrigin]!
    this.save()
  }
  private restart(): void {
    if (!this.isStopped || this.isHeld) return
    this.s[L.Flow] = Flow.RUNNING
    this.mark()
  }
  private get isHeld(): boolean {
    const flow = this.s[L.Flow]
    return flow === Flow.HELD || flow === Flow.HELD_MUTED
  }
  /** A program stops the output. What is there by now can still be read. */
  hold(): void {
    const { s } = this
    if (this.isHeld) return
    if (!this.isStopped) {
      this.mark()
      s[L.StopAt] = s[L.OutHead]!
    }
    s[L.Flow] = this.isMuted ? Flow.HELD_MUTED : Flow.HELD
    this.save()
  }
  /** Starts output that a program has stopped, and no other. */
  letGo(): void {
    if (!this.isHeld) return
    this.s[L.Flow] = Flow.RUNNING
    this.mark()
    this.save()
  }
  /** One of the keys goes to the other side as it is. Without room it is lost, as on Linux. */
  send(which: Cc): void {
    const byte = this.key(which)
    if (byte === DISABLED || this.room < 1) return
    this.push(byte)
    this.save()
  }

  /** One typed byte. Answers the signal it means, or undefined when it has to wait. */
  private takeKey(raw: number): KeySignal | undefined {
    const { iflag, s } = this
    const input = this.stripped(raw)
    if (s[L.Literal]) {
      if (!this.ordinary(input, (this.lflag & Lflag.ECHO) !== 0)) return undefined
      s[L.Literal] = 0
      return KeySignal.NONE
    }
    if (iflag & Iflag.IXON && this.flowKey(input)) return KeySignal.NONE
    // Asked for the byte that was typed, not for what the settings make of a return.
    const signal = this.lflag & Lflag.ISIG ? this.signalOf(input) : KeySignal.NONE
    if (signal !== KeySignal.NONE) {
      this.signalKey(input)
      return signal
    }
    if (iflag & Iflag.IXANY) this.restart()
    const byte = this.mapped(input)
    if (byte < 0) return KeySignal.NONE
    const taken = this.isLineMode ? this.lineKey(byte) : this.rawKey(byte, input)
    return taken ? KeySignal.NONE : undefined
  }
  private stripped(byte: number): number {
    return this.iflag & Iflag.ISTRIP ? byte & SEVEN_BITS : byte
  }
  private mapped(byte: number): number {
    if (byte === Ascii.CR && this.iflag & Iflag.IGNCR) return -1
    if (byte === Ascii.CR && this.iflag & Iflag.ICRNL) return Ascii.LF
    return byte === Ascii.LF && this.iflag & Iflag.INLCR ? Ascii.CR : byte
  }
  private flowKey(byte: number): boolean {
    if (byte === DISABLED) return false
    if (byte === this.key(Cc.START)) {
      this.restart()
      return true
    }
    if (byte !== this.key(Cc.STOP)) return false
    if (this.isStopped) return true
    this.s[L.StopAt] = this.s[L.MarkAt]!
    this.s[L.Flow] = Flow.STOPPED
    return true
  }
  private signalOf(byte: number): KeySignal {
    if (byte === DISABLED) return KeySignal.NONE
    if (byte === this.key(Cc.INTR)) return KeySignal.INT
    if (byte === this.key(Cc.QUIT)) return KeySignal.QUIT
    return byte === this.key(Cc.SUSP) ? KeySignal.TSTP : KeySignal.NONE
  }
  /** The signal never waits for its echo. */
  private signalKey(byte: number): void {
    const flushes = (this.lflag & Lflag.NOFLSH) === 0
    if (flushes) {
      this.dropInput()
      this.backToMark()
    }
    this.restart()
    const shows = (): boolean => !(this.lflag & Lflag.ECHO) || this.tryEcho(byte, byte === Ascii.LF)
    if (shows() || !flushes) return
    // On Linux the key throws away the output that nobody has seen, too. Here only when its echo needs the room.
    this.save()
    this.dropOutput()
    shows()
  }
  /** Everything that may be seen. */
  private dropOutput(): void {
    Atomics.store(this.store.words, this.row + L.OutTail, this.shownEnd)
  }
  /** To wait for room in stopped output would keep the key that starts it again from being read. */
  private mute(): boolean {
    if (!this.isStopped) return false
    this.s[L.Flow] = this.isHeld ? Flow.HELD_MUTED : Flow.MUTED
    return true
  }
  private get isMuted(): boolean {
    const flow = this.s[L.Flow]
    return flow === Flow.MUTED || flow === Flow.HELD_MUTED
  }

  // Line mode

  private get typed(): number {
    return (this.s[L.EditHead]! - this.s[L.ReadHead]!) | 0
  }
  private typedByte(index: number): number {
    return this.store.bytes[this.read_ + ((this.s[L.ReadHead]! + index) & (this.size.read - 1))]!
  }
  /** Puts a byte behind the typed line. Bytes that a dying Worker's update may still bring back are not written over. */
  private append(byte: number): void {
    const { s, store: { words, bytes } } = this
    const at = s[L.EditHead]!
    if (((words[this.row + L.EditHead]! - at) | 0) > 0) this.save()
    bytes[this.read_ + (at & (this.size.read - 1))] = byte
    s[L.EditHead] = at + 1
  }
  private shorten(length: number): void {
    this.s[L.EditHead] = this.s[L.ReadHead]! + length
  }
  private lineKey(byte: number): boolean {
    const { lflag } = this
    const shows = (lflag & Lflag.ECHO) !== 0
    const echo = shows && !this.isMuted
    const extended = byte !== DISABLED && (lflag & Lflag.IEXTEN) !== 0
    const is = (which: Cc): boolean => byte !== DISABLED && byte === this.key(which)
    if (is(Cc.ERASE)) return this.erase(byte, echo, false)
    const kill = is(Cc.KILL)
    if ((extended || kill) && is(Cc.WERASE)) return this.erase(byte, echo, true)
    if (kill) return this.kill(byte, echo)
    if (extended && is(Cc.LNEXT)) return this.quote(echo && (lflag & Lflag.ECHOCTL) !== 0)
    if (extended && shows && is(Cc.REPRINT)) return !echo || this.reprint(byte) || this.mute()
    if (is(Cc.EOF)) return this.endOfFile()
    if (byte === Ascii.LF || is(Cc.EOL)) return this.endLine(byte, echo || (byte === Ascii.LF && (lflag & Lflag.ECHONL) !== 0))
    return this.ordinary(byte, echo)
  }
  private ordinary(byte: number, echo: boolean): boolean {
    if (this.typed >= this.size.line - 1) {
      if (!(this.iflag & Iflag.IMAXBEL) || this.isMuted) return true
      if (this.room < 1) return this.mute()
      this.emit(Ascii.BEL)
      this.mark()
      return true
    }
    if (echo && !this.echoData(byte, byte === Ascii.LF, this.typed === 0)) return false
    this.append(byte)
    return true
  }
  private quote(shown: boolean): boolean {
    if (shown) {
      if (this.room >= 2) {
        this.emit(Ascii.CARET)
        this.emit(Ascii.BS)
      } else if (!this.mute()) return false
    }
    this.s[L.Literal] = 1
    return true
  }
  private finishLine(): void {
    const { s, store } = this
    const at = this.lines + (s[L.LineHead]! & (this.size.lines - 1))
    s[L.ReadHead] = s[L.EditHead]!
    store.words[at] = s[L.EditHead]!
    s[L.LineHead]!++
    s[L.Arrived]!++
  }
  private get isFull(): boolean {
    return this.finishedLines >= this.size.lines
  }
  private endOfFile(): boolean {
    if (this.isFull || (this.typed > 0 && this.readable + this.typed > this.size.readable)) return false
    this.finishLine()
    return true
  }
  private endLine(byte: number, echo: boolean): boolean {
    if (this.isFull || this.readable + this.typed + 1 > this.size.readable) return false
    if (echo && !this.isMuted) {
      if (this.outputLength(byte, this.s[L.Column]!) <= this.room) this.emit(byte)
      else if (!this.mute()) return false
    }
    this.append(byte)
    this.finishLine()
    return true
  }
  private kill(byte: number, echo: boolean): boolean {
    if (this.typed === 0) return true
    if (echo && !this.showKilled(byte) && !this.mute()) return false
    this.shorten(0)
    return true
  }
  /** The line goes off the screen, or it stays there behind the key, and the next one begins below it. */
  private showKilled(byte: number): boolean {
    if ((this.lflag & WIPES) === WIPES) return this.showErased(0)
    const newline = (this.lflag & Lflag.ECHOK) !== 0
    const reserve = newline ? this.outputLength(Ascii.LF, 0) : 0
    const sent = this.tryEcho(byte, byte === Ascii.LF, false, reserve)
    if (sent && newline) this.emit(Ascii.LF)
    return sent
  }
  private erase(byte: number, echo: boolean, word: boolean): boolean {
    const start = this.eraseStart(word)
    if (start === this.typed) return true
    if (echo) {
      const visual = word || (this.lflag & Lflag.ECHOE) !== 0
      if (!(visual ? this.showErased(start) : this.tryEcho(byte)) && !this.mute()) return false
    }
    this.shorten(start)
    return true
  }
  private eraseStart(word: boolean): number {
    let start = this.typed
    let inWord = false
    for (let i = start - 1; i >= 0; i--) {
      const byte = this.typedByte(i)
      // The rest of a character. Without its first byte it stays.
      if (this.isContinuation(byte)) continue
      if (!word) return i
      if (isWordByte(byte)) inWord = true
      else if (inWord) break
      start = i
    }
    return start
  }
  private showErased(start: number): boolean {
    if (!this.erasedFits(start)) return false
    for (let i = this.typed - 1; i >= start; i--) {
      const count = this.erasedLength(i)
      if (this.typedByte(i) === Ascii.TAB) this.backOver(count)
      else for (let n = 0; n < count; n += ERASED_COLUMN) this.eraseColumn()
    }
    return true
  }
  private erasedFits(start: number): boolean {
    let { room } = this
    if (room >= (this.typed - start) * TAB_STOP) return true
    for (let i = this.typed - 1; i >= start && room >= 0; i--) room -= this.erasedLength(i)
    return room >= 0
  }
  private backOver(columns: number): void {
    for (let i = 0; i < columns; i++) this.push(Ascii.BS)
    this.s[L.Column] = Math.max(0, this.s[L.Column]! - columns)
  }
  private eraseColumn(): void {
    this.emit(Ascii.BS)
    this.emit(Ascii.SPACE)
    this.emit(Ascii.BS)
  }
  private erasedLength(index: number): number {
    const byte = this.typedByte(index)
    return byte === Ascii.TAB ? this.erasedTab(index) : this.columnsOf(byte) * ERASED_COLUMN
  }
  /** A tab before this one has set the column. Only the first one depends on where the line began. */
  private erasedTab(index: number): number {
    let columns = 0
    for (let i = index - 1; i >= 0; i--) {
      const byte = this.typedByte(i)
      if (byte === Ascii.TAB) return tabWidth(columns)
      columns += this.columnsOf(byte)
    }
    return tabWidth(this.s[L.Origin]! + columns)
  }
  private columnsOf(byte: number): number {
    if (byte === Ascii.LF || isControl(byte)) return this.lflag & Lflag.ECHOCTL ? 2 : 0
    return this.isContinuation(byte) ? 0 : 1
  }
  private reprint(key: number): boolean {
    const { s } = this
    if (!(this.oflag & Oflag.ONOCR) && this.room < this.typed + 2) return false
    const [head, column, origin] = [s[L.OutHead]!, s[L.Column]!, s[L.Origin]!]
    if (this.echoAgain(key)) return true
    s[L.OutHead] = head
    s[L.Column] = column
    s[L.Origin] = origin
    return false
  }
  private echoAgain(key: number): boolean {
    if (!this.tryEcho(key, key === Ascii.LF) || !this.tryEcho(Ascii.LF)) return false
    for (let i = 0; i < this.typed; i++) {
      const byte = this.typedByte(i)
      if (!this.tryEcho(byte, byte === Ascii.LF)) return false
    }
    return true
  }

  // Raw mode

  private rawKey(byte: number, input: number): boolean {
    if (this.readable >= this.size.readable) return false
    // A line feed that was typed as such shows as ^J, one that stands for a carriage return as a new line.
    if (this.lflag & Lflag.ECHO && !this.echoData(byte, input === Ascii.LF, false)) return false
    this.append(byte)
    this.s[L.ReadHead] = this.s[L.EditHead]!
    this.s[L.Arrived]!++
    return true
  }

  // Echo and output

  private echoData(byte: number, literal: boolean, startsLine: boolean): boolean {
    return this.isMuted || this.tryEcho(byte, literal, startsLine) || this.mute()
  }
  private tryEcho(byte: number, literal = false, startsLine = false, reserve = 0): boolean {
    const { s } = this
    const caret = this.asCaret(byte, literal)
    if (this.room < this.echoLength(byte, caret) + reserve) return false
    if (startsLine) s[L.Origin] = s[L.Column]!
    this.echo(byte, caret)
    return true
  }
  private asCaret(byte: number, literal: boolean): boolean {
    return (this.lflag & Lflag.ECHOCTL) !== 0 && (literal || isControl(byte))
  }
  private echoLength(byte: number, caret: boolean): number {
    return caret ? 2 : this.outputLength(byte, this.s[L.Column]!)
  }
  private echo(byte: number, caret: boolean): void {
    if (!caret) return this.emit(byte)
    this.push(Ascii.CARET)
    this.push(byte ^ CARET_BIT)
    this.s[L.Column]! += 2
  }
  private isContinuation(byte: number): boolean {
    return (byte & 0xc0) === 0x80 && (this.iflag & Iflag.IUTF8) !== 0
  }
  outputLength(byte: number, column: number): number {
    const { oflag } = this
    if (!(oflag & Oflag.OPOST)) return 1
    if (byte === Ascii.LF) return oflag & Oflag.ONLCR ? 2 : 1
    return byte === Ascii.CR && oflag & Oflag.ONOCR && column === 0 ? 0 : 1
  }
  private push(byte: number): void {
    const { s } = this
    this.store.bytes[this.out + (s[L.OutHead]! & (this.size.out - 1))] = byte
    s[L.OutHead]!++
  }
  /** One byte of output through the output settings. The caller has looked for room. */
  private emit(byte: number): void {
    const { s, oflag } = this
    if (!(oflag & Oflag.OPOST)) return this.push(byte)
    if (byte === Ascii.LF) return this.newline()
    if (byte === Ascii.CR) return this.carriageReturn()
    this.push(byte)
    if (byte === Ascii.BS) s[L.Column] = Math.max(0, s[L.Column]! - 1)
    else if (byte === Ascii.TAB) s[L.Column]! += tabWidth(s[L.Column]!)
    else if (byte >= Ascii.SPACE && byte !== Ascii.DEL && !this.isContinuation(byte)) s[L.Column]!++
  }
  private newline(): void {
    const { s, oflag } = this
    if (oflag & Oflag.ONLCR) {
      this.push(Ascii.CR)
      this.push(Ascii.LF)
      s[L.Column] = s[L.Origin] = 0
      return
    }
    this.push(Ascii.LF)
    if (oflag & Oflag.ONLRET) s[L.Column] = 0
    s[L.Origin] = s[L.Column]!
  }
  private carriageReturn(): void {
    const { s, oflag } = this
    if (oflag & Oflag.ONOCR && s[L.Column] === 0) return
    this.push(oflag & Oflag.OCRNL ? Ascii.LF : Ascii.CR)
    if (!(oflag & Oflag.OCRNL) || oflag & Oflag.ONLRET) s[L.Column] = s[L.Origin] = 0
  }

  /** What a program prints. Answers how much of it found room. */
  write(from: Uint8Array): number {
    if (this.isStopped) return 0
    const plain = !(this.oflag & Oflag.OPOST)
    let at = 0
    while (at < from.length) {
      const run = plain ? from.length - at : this.printable(from, at)
      if (run === 0) {
        if (this.room < this.outputLength(from[at]!, this.s[L.Column]!)) break
        this.emit(from[at++]!)
        continue
      }
      const count = Math.min(run, this.room)
      this.copyOut(from, at, count)
      if (!plain) this.s[L.Column]! += count
      at += count
      if (count < run) break
    }
    this.save()
    return at
  }
  /** Bytes from `at` that take one column each and stay as they are. */
  private printable(from: Uint8Array, at: number): number {
    let end = at
    while (end < from.length && from[end]! >= Ascii.SPACE && from[end]! < Ascii.DEL) end++
    return end - at
  }
  private copyOut(from: Uint8Array, offset: number, count: number): void {
    const { s, store: { bytes } } = this
    const at = s[L.OutHead]! & (this.size.out - 1)
    const first = Math.min(count, this.size.out - at)
    bytes.set(from.subarray(offset, offset + first), this.out + at)
    if (first < count) bytes.set(from.subarray(offset + first, offset + count), this.out)
    s[L.OutHead]! += count
  }

  // Reading

  /** What a program's read gets: a line, or outside line mode the bytes there are, when there are as many as it needs. */
  read(into: Uint8Array, least: number): number {
    if (into.length === 0) return 0
    if (this.isLineMode) return this.finishedLines > 0 ? this.readLine(into) : NOTHING
    if (this.readable === 0 || this.readable < Math.min(into.length, least)) return NOTHING
    return this.copyIn(into, this.readable)
  }
  private readLine(into: Uint8Array): number {
    const { s } = this
    const end = this.store.words[this.lines + (s[L.LineTail]! & (this.size.lines - 1))]!
    if (end === s[L.ReadTail]) {
      s[L.LineTail]!++
      this.save()
      return 0
    }
    const left = (end - s[L.ReadTail]!) | 0
    if (into.length >= left) s[L.LineTail]!++
    return this.copyIn(into, left)
  }
  private copyIn(into: Uint8Array, held: number): number {
    const { s, store: { bytes } } = this
    const count = Math.min(into.length, held)
    const at = s[L.ReadTail]! & (this.size.read - 1)
    const first = Math.min(count, this.size.read - at)
    into.set(bytes.subarray(this.read_ + at, this.read_ + at + first))
    if (first < count) into.set(bytes.subarray(this.read_, this.read_ + count - first), first)
    s[L.ReadTail]! += count
    // Saved before anything else is typed into the room it leaves.
    this.save()
    return count
  }
  /** Takes shown output. Needs no lock, but there may be only one reader. */
  takeOutput(into: Uint8Array): number {
    const { words, bytes } = this.store
    for (;;) {
      const tail = Atomics.load(words, this.row + L.OutTail)
      const count = Math.min(into.length, (Atomics.load(words, this.row + L.Shown) - tail) | 0)
      if (count <= 0) return 0
      const at = tail & (this.size.out - 1)
      const first = Math.min(count, this.size.out - at)
      into.set(bytes.subarray(this.out + at, this.out + at + first))
      if (first < count) into.set(bytes.subarray(this.out, this.out + count - first), first)
      // It fails when a program has thrown the output away meanwhile.
      if (Atomics.compareExchange(words, this.row + L.OutTail, tail, (tail + count) | 0) === tail) return count
    }
  }

  // Settings

  /** New settings, as the words of `struct termios`. */
  setTermios(next: Int32Array): void {
    const { s, store, termios } = this
    const wasLineMode = this.isLineMode
    for (let i = 0; i < TermiosWord.WORDS; i++) if (store.words[termios + i] !== next[i]) store.set(termios + i, next[i]!)
    this.iflag = next[TermiosWord.IFLAG]!
    this.oflag = next[TermiosWord.OFLAG]!
    this.lflag = next[TermiosWord.LFLAG]!
    if (!(this.iflag & Iflag.IXON)) this.restart()
    if (wasLineMode && !this.isLineMode) {
      s[L.Literal] = 0
      s[L.LineTail] = s[L.LineHead]!
      if (this.typed > 0) s[L.Arrived]!++
      s[L.ReadHead] = s[L.EditHead]!
    }
    if (!wasLineMode && this.isLineMode && this.readable > 0) this.finishLine()
    this.save()
  }
  flush(what: Flush): void {
    const { s } = this
    if (what !== Flush.OUTPUT) this.dropInput()
    if (what === Flush.INPUT) return this.save()
    if (s[L.OutHead] === this.shownEnd) {
      s[L.Column] = 0
      if (this.isStopped) this.mark()
    }
    this.save()
    this.dropOutput()
  }
  /** Finished lines and the typed one. */
  private dropInput(): void {
    const { s } = this
    s[L.LineTail] = s[L.LineHead]!
    s[L.ReadTail] = s[L.ReadHead] = s[L.EditHead]!
  }
  /** Nobody will type or look any more. What is finished can still be read. */
  close(): void {
    const { s, row, store: { words } } = this
    s[L.Literal] = 0
    if (this.isStopped) s[L.OutHead] = s[L.StopAt]!
    s[L.Flow] = Flow.RUNNING
    s[L.RawTail] = Atomics.load(words, row + L.RawHead)
    this.shorten(0)
    // One change with the rest of the hang-up. Output may be looked at up to the same place as before.
    this.putState()
  }
  discard(): void {
    const { s } = this
    s[L.LineTail] = s[L.LineHead]!
    s[L.ReadTail] = s[L.ReadHead]!
    this.save()
  }
}
