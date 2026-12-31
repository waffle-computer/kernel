import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { PartProperty } from "../rules.ts"
import { TerminalProperty } from "./properties.ts"

const { JOBS, KERNEL, LINE, PAGE_SCREEN, TABLES, TTY } = Source
const {
  ANSWERS,
  ECHO,
  ENDS,
  FRONT,
  GOES_ON,
  INPUT,
  LEFT,
  LINES,
  OWN_WORD,
  ROW,
  SCREEN,
  SETTINGS,
  STOPS,
  TURNS,
} = TerminalProperty

/** Who may print, and what of it the page gets. */
const ofOutput = [
  fault(
    "others-write-between-two-parts-of-a-call",
    TURNS,
    TTY,
    "      if (writer !== 0 && writer !== slot + 1) return",
    "      if (writer < 0) return",
  ),
  fault(
    "turn-given-up-after-each-part",
    TURNS,
    TTY,
    "      if (count === from.length && !goesOn) this.giveTurn(slot, terminal)\n",
    "      if (count === from.length) this.giveTurn(slot, terminal)\n",
  ),
  fault(
    "new-settings-that-do-not-wait-for-a-writer",
    TURNS,
    TTY,
    "request === Ioctl.TCSETS ? 0 : this.afterWriter(slot, terminal)",
    "0",
  ),
  fault(
    "turn-kept-by-a-writer-that-is-gone",
    GOES_ON,
    TTY,
    "    kernel.onAway = (slot) => this.callLeft(slot)\n",
    "",
  ),
  fault(
    "no-second-look-at-the-room",
    GOES_ON,
    TTY,
    "    this.want(terminal, room)\n    return this.line(terminal).write(from)\n",
    "    this.want(terminal, room)\n    return 0\n",
  ),
  fault(
    "print-says-that-all-went-in",
    ANSWERS,
    TTY,
    "      if (count > 0) {\n        this.show(terminal)\n        return count\n",
    "      if (count > 0) {\n        this.show(terminal)\n        return from.length\n",
  ),
  fault(
    "output-shown-before-it-counts",
    SCREEN,
    LINE,
    "    store.savepoint()\n    const shown = this.shownEnd\n",
    "    const shown = this.shownEnd\n",
  ),
  fault(
    "page-told-of-output-only-when-it-has-all-before",
    SCREEN,
    LINE,
    "    if (words[row + L.Shown] !== shown) Atomics",
    "    if (words[row + L.Shown] !== shown && this.tail === words[row + L.Shown]) Atomics",
  ),
  fault(
    "page-asks-who-is-left-after-its-last-look",
    SCREEN,
    PAGE_SCREEN,
    "      if (isLast) return undefined\n",
    "      if (this.isLast || this.screens.terminals.isLeft(this.terminal)) return undefined\n",
  ),
  fault(
    "printed-although-a-key-has-stopped-it",
    STOPS,
    LINE,
    "    if (this.isStopped) return 0\n    const plain",
    "    const plain",
  ),
  fault(
    "output-of-an-ended-writer-never-told",
    SCREEN,
    TTY,
    "    this.line(terminal).save()\n    this.goOn(terminal)\n",
    "    this.goOn(terminal)\n",
  ),
  fault(
    "output-dropped-by-each-interrupt",
    SCREEN,
    LINE,
    "    if (shows() || !flushes) return\n",
    "    if (!flushes && shows()) return\n",
  ),
  fault(
    "output-dropped-with-the-input",
    SCREEN,
    LINE,
    "    if (what === Flush.INPUT) return this.save()\n",
    "",
  ),
]
/** What becomes of typed keys. */
const ofInput = [
  fault(
    "printed-text-taken-back-with-the-echo",
    ECHO,
    LINE,
    "    if (!this.isStopped) this.mark()\n    this.draining = true\n",
    "    this.draining = true\n",
  ),
  // Of what programs print it still hears.
  fault(
    "page-not-told-of-an-echo",
    SCREEN,
    TTY,
    "    const { arrived } = line\n    if (!this.takesKeys(terminal, line)) this.note(terminal)\n    if (line.arrived !== arrived || line.hasInput) this.kernel.wakeWaiters(rowOf(terminal) + Y.ReadWait)\n    if (this.get(terminal, Y.Master) === Master.PROGRAM) this.kernel.wakeWaiters(rowOf(terminal) + Y.MasterWait)\n    this.show(terminal)\n",
    "    const { arrived } = line\n    const isEcho = line.isEmpty && !line.isStopped\n    if (!this.takesKeys(terminal, line)) this.note(terminal)\n    if (line.arrived !== arrived || line.hasInput) this.kernel.wakeWaiters(rowOf(terminal) + Y.ReadWait)\n    if (!isEcho) this.show(terminal)\n",
  ),
  fault(
    "nothing-shown-while-the-output-is-stopped",
    ECHO,
    LINE,
    "    return this.isMuted || this.tryEcho(byte, literal, startsLine) || this.mute()\n",
    "    return this.isMuted || this.mute() || this.tryEcho(byte, literal, startsLine)\n",
  ),
  fault(
    "any-key-starts-the-output-again",
    STOPS,
    LINE,
    "    if (iflag & Iflag.IXANY) this.restart()\n    const byte = this.mapped(input)\n",
    "    this.restart()\n    const byte = this.mapped(input)\n",
  ),
  fault(
    "output-still-stopped-after-an-interrupt",
    STOPS,
    LINE,
    "    this.restart()\n    const shows = ",
    "    const shows = ",
  ),
  fault(
    "input-kept-although-it-is-interrupted",
    INPUT,
    LINE,
    "      this.dropInput()\n      this.backToMark()\n",
    "      this.backToMark()\n",
  ),
  fault(
    "input-dropped-by-any-new-settings",
    INPUT,
    TTY,
    "    if (request === Ioctl.TCSETSF) this.flush(terminal, Flush.INPUT)\n",
    "    this.flush(terminal, Flush.INPUT)\n",
  ),
  fault(
    "output-dropped-by-new-settings",
    SCREEN,
    TTY,
    "    if (request === Ioctl.TCSETSF) this.flush(terminal, Flush.INPUT)\n",
    "    if (request === Ioctl.TCSETSF) this.flush(terminal, Flush.BOTH)\n",
  ),
  fault(
    "keys-dropped-that-nobody-has-looked-at",
    ECHO,
    TTY,
    "    if (what !== Flush.OUTPUT) this.takesKeys(terminal, this.line(terminal))\n",
    "    if (what !== Flush.OUTPUT) this.put(terminal, T.Rules + L.RawTail, Atomics.load(this.kernel.words, rowOf(terminal) + T.Rules + L.RawHead))\n",
  ),
  fault(
    "typed-over-keys-that-may-come-back",
    INPUT,
    LINE,
    "size - ((head - Atomics.load(words, this.row + L.Taken)) | 0)",
    "size - ((head - Atomics.load(words, this.row + L.RawTail)) | 0)",
  ),
  fault(
    "keys-said-to-be-taken-before-it-counts",
    INPUT,
    LINE,
    "    this.putState()\n    store.savepoint()\n",
    "    this.putState()\n    Atomics.store(words, row + L.Taken, this.s[L.RawTail]!)\n    store.savepoint()\n",
  ),
  fault(
    "page-not-told-of-room-for-the-rest-of-a-paste",
    GOES_ON,
    TTY,
    "    if (isFull && words[row + L.RawTail] !== tail) this.showPage(terminal)\n",
    "",
  ),
  // The keys that nobody has looked at go with the terminal. Here the others show too much.
  fault(
    "more-shown-than-typed-once-the-terminal-is-shut",
    ECHO,
    LINE,
    "    this.draining = true\n",
    "    this.draining = true\n    if (Atomics.load(words, this.row + L.WORDS + 10)) this.echo(97, false)\n",
  ),
  // Beside what the last keys before the one that stops the output have shown. This is also what the page may see.
  fault(
    "all-output-dropped-when-a-stopped-terminal-is-shut",
    SCREEN,
    LINE,
    "    if (this.isStopped) s[L.OutHead] = s[L.StopAt]!\n",
    "    if (this.isStopped) s[L.OutHead] = this.tail\n",
  ),
  // Beside what the key that interrupts may throw away for want of room.
  fault(
    "keys-before-an-interrupt-always-left-out",
    INPUT,
    LINE,
    "      const signal = this.takeKey(raw)\n",
    "      const signal = this.keysBeforeSignal() > 0 ? undefined : this.takeKey(raw)\n",
  ),
  fault(
    "all-finished-lines-read-at-once",
    LINES,
    LINE,
    "    const left = (end - s[L.ReadTail]!) | 0\n",
    "    const left = this.readable\n",
  ),
  fault(
    "read-ignores-the-least-count",
    LINES,
    TTY,
    "nonblocking || isOver ? 1 : leastOf(read)",
    "1",
  ),
  fault(
    "read-without-its-time-limit",
    GOES_ON,
    TTY,
    "    if (tenthsOf(read) > 0) this.setLimit(line, state, tenthsOf(read))\n",
    "",
  ),
  // This core leaves the keys in the terminal until there are enough.
  fault(
    "read-waits-although-there-are-enough-keys",
    GOES_ON,
    LINE,
    "this.readable < Math.min(into.length, least)",
    "this.readable <= Math.min(into.length, least)",
  ),
  fault("read-gives-up-too-early", LINES, TTY, "const TENTH_MS = 100\n", "const TENTH_MS = 60\n"),
  // It goes on when its time is over, and not when more keys come.
  fault(
    "reader-with-some-keys-not-told-of-more",
    GOES_ON,
    TTY,
    "      return this.kernel.waitOn(slot, rowOf(terminal) + Y.ReadWait)\n",
    "      if (state.until < Infinity) return this.kernel.block(slot)\n      return this.kernel.waitOn(slot, rowOf(terminal) + Y.ReadWait)\n",
  ),
  fault(
    "reader-not-told-of-new-keys",
    GOES_ON,
    TTY,
    "    if (line.arrived !== arrived || line.hasInput) this.kernel",
    "    if (line.arrived !== arrived && false) this.kernel",
  ),
  // The wake for the second line comes in time, and the reader has waited for that of the first one since that was typed.
  fault(
    "reader-told-only-of-the-second-line",
    GOES_ON,
    TTY,
    "    if (line.arrived !== arrived || line.hasInput) this.kernel",
    "    if (line.finishedLines > 1) this.kernel",
  ),
  // Whoever has the keys takes it off the list at once.
  fault(
    "reader-told-with-the-next-change",
    GOES_ON,
    TTY,
    "    if (line.arrived !== arrived || line.hasInput) this.kernel.wakeWaiters(rowOf(terminal) + Y.ReadWait)\n",
    `    if (line.arrived !== arrived || line.hasInput) {
      const { wakes } = this.kernel
      const before = wakes.length
      this.kernel.wakeWaiters(rowOf(terminal) + Y.ReadWait)
      const late = wakes.splice(before)
      wakes.push(...(this.late ?? []))
      this.late = late
    }
`,
  ),
  // Whoever comes with keys after that finds nobody whom it could tell.
  fault(
    "reader-off-its-list-and-not-told",
    GOES_ON,
    TTY,
    "    // Somebody may have been waiting for a line that is theirs only now, or no longer.\n    this.kernel.wakeWaiters(rowOf(terminal) + Y.ReadWait)\n",
    "    this.kernel.set(rowOf(terminal) + Y.ReadWait, 0)\n",
  ),
  // Somebody had taken the reader off the list and ended before it woke it.
  fault(
    "reader-not-told-at-a-burial",
    GOES_ON,
    KERNEL,
    "    this.wakeEveryone()\n    if (this.handles) await this.freeOwn(this.handles, worker, isPointless)\n",
    "    if (this.handles) await this.freeOwn(this.handles, worker, isPointless)\n",
  ),
  // These three stand beside the known fault. Here the time is not over yet.
  fault(
    "read-ends-as-soon-as-its-input-is-gone",
    ENDS,
    TTY,
    "    if (isOver) return 0\n",
    "    if (isOver || (begun !== 0 && state.until !== Infinity && line.readable === 0)) return 0\n",
  ),
  // Here there is something that it could take. A seed finds this too, when nobody throws anything away. In the list somebody does each
  // time.
  fault(
    "read-ends-with-nothing-although-keys-are-left",
    ENDS,
    TTY,
    "nonblocking || isOver ? 1 : leastOf(read)",
    "nonblocking ? 1 : leastOf(read)",
  ),
  // And here nobody has thrown anything away.
  fault(
    "read-gives-up-before-the-first-key",
    ENDS,
    TTY,
    "    if (line.readable === 0) state.until = Infinity\n    else if (state.arrived",
    "    if (state.arrived",
  ),
  fault(
    "reader-not-told-of-new-settings",
    GOES_ON,
    TTY,
    "    this.line(terminal).setTermios(next)\n    this.goOn(terminal)\n",
    "    this.line(terminal).setTermios(next)\n",
  ),
]
const SLEEPS = "  sleep(kernel.words, wakeWordOf(kernel), seen, limitMs)\n"
const sleepsElsewhere = (when: string): string => `  const isWrong = ${when}
  const word = wakeWordOf(kernel) + (isWrong ? KernelRows.W.Used - KernelRows.W.Wake : 0)
  sleep(kernel.words, word, isWrong ? Atomics.load(kernel.words, word) : seen, limitMs)
`
/** Where programs sleep. Both cores leave that to the same function. */
const ofSleep = [
  fault(
    "sleeps-for-another-word-until-its-time-is-over",
    OWN_WORD,
    TABLES,
    SLEEPS,
    sleepsElsewhere("limitMs < Infinity"),
  ),
  fault(
    "sleeps-for-another-word-without-an-end",
    OWN_WORD,
    TABLES,
    SLEEPS,
    sleepsElsewhere("limitMs === Infinity"),
  ),
]
/** Whom the terminal stops and ends. */
const ofPrograms = [
  fault(
    "key-interrupts-the-session-and-not-the-group-in-front",
    ENDS,
    TTY,
    "signalGroup(this.kernel, this.get(terminal, T.Foreground), signal)\n    this.lines",
    "signalGroup(this.kernel, this.get(terminal, Y.Session), signal)\n    this.lines",
  ),
  fault(
    "new-size-sent-as-a-hang-up",
    ENDS,
    TTY,
    "signalGroup(this.kernel, this.get(terminal, T.Foreground), Signal.WINCH)",
    "signalGroup(this.kernel, this.get(terminal, T.Foreground), Signal.HUP)",
  ),
  fault(
    "every-group-without-a-shell-is-hung-up",
    ENDS,
    JOBS,
    "if (hasStopped(kernel, group) && isOrphaned(kernel, group, session, slot)) hangUp",
    "if (isOrphaned(kernel, group, session, slot)) hangUp",
  ),
  fault(
    "writers-behind-are-always-held-back",
    ENDS,
    TTY,
    "      if (kernel.words[row + T.Termios + TermiosWord.LFLAG]! & Lflag.TOSTOP) {\n",
    "      {\n",
  ),
  fault(
    "reader-behind-reads",
    FRONT,
    TTY,
    "begun === 0 ? this.background(slot, terminal, Signal.TTIN, -Errno.IO) : 0",
    "0",
  ),
  fault(
    "writer-behind-prints",
    FRONT,
    TTY,
    "      if (kernel.words[row + T.Termios + TermiosWord.LFLAG]! & Lflag.TOSTOP) {\n",
    "      if (slot < 0) {\n",
  ),
  fault(
    "end-of-the-shell-tells-nobody",
    ENDS,
    TTY,
    "    this.release(terminal)\n    if (group > 0) signalGroup(this.kernel, group, Signal.HUP, slot)\n",
    "    this.release(terminal)\n",
  ),
  fault(
    "hang-up-tells-nobody",
    ENDS,
    TTY,
    "    kernel.sendLocked(leader, Signal.HUP)\n    kernel.sendLocked(leader, Signal.CONT)\n",
    "",
  ),
  fault(
    "reader-behind-gets-an-error",
    ENDS,
    TTY,
    "    if (isOrphaned(kernel, group, words[row + P.Session]!, NONE)) return -Errno.IO\n",
    "    if (signal === Signal.TTIN) return -Errno.IO\n",
  ),
]
/** What the page leaves in the row, and what is left there. */
const ofTheRow = [
  fault(
    "notes-of-the-page-forgotten-when-a-worker-ends",
    SETTINGS,
    TTY,
    "    kernel.onRecovered = () => this.noteAll()\n",
    "",
  ),
  fault(
    "nobody-looks-for-notes-after-the-lock",
    LEFT,
    TTY,
    "    kernel.mutex.onDropped = () => kernel.pageCore ? kernel.pageCore.afterDrop?.() : this.serveNotes()\n",
    "",
  ),
  fault(
    "page-not-woken",
    PartProperty.CALLED,
    KERNEL,
    "    if (at < PROC_BASE) return void Atomics.notify(words, at)\n",
    "    if (at < PROC_BASE) return\n",
  ),
  fault(
    "newer-size-forgotten",
    SETTINGS,
    TTY,
    "      Atomics.compareExchange(this.kernel.words, row + Y.AskedSize, size, 0)\n",
    "      Atomics.store(this.kernel.words, row + Y.AskedSize, 0)\n",
  ),
  fault(
    "group-in-front-changed-without-the-lock",
    ROW,
    TTY,
    "    this.put(terminal, T.Foreground, group)\n    // Somebody may",
    "    this.kernel.commit()\n    this.kernel.words[rowOf(terminal) + T.Foreground] = group\n    this.kernel.mutex.take()\n    // Somebody may",
  ),
  fault(
    "terminal-kept-by-a-session-without-a-leader",
    SETTINGS,
    TTY,
    "    kernel.onLeaderEnd = (slot) => this.leaderEnds(slot)\n",
    "",
  ),
]

export const faults = ofOutput.concat(ofInput, ofSleep, ofPrograms, ofTheRow)
