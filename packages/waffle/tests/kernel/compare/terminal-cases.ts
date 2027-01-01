/** Calls on terminals. The caller has the master as descriptor 0 and the other side as 1, unless a case says otherwise. */
import { SignalMode } from "../../../kernel/abi/wire.ts"
import {
  Cc,
  CC_BYTE,
  FlowCall,
  Flush,
  Iflag,
  Ioctl,
  Lflag,
  Oflag,
  PtyFlag,
  TermiosWord,
} from "../../../kernel/tables/termios.ts"
import { G, Job, P, Signal, T, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { L, PTY_MAJOR, RINGS, Y } from "../../../kernel/tables/terminal.ts"
import * as page from "../core/page-terminals.ts"
import { GONE } from "../world.ts"
import { as, type Cases, joined, close, neverWaits, open, pipe, thread, unlink } from "./case.ts"
import type { Answer, At, Given, Program } from "./program.ts"

/** Why Linux answers otherwise. */
const SOME_LINES = "ab\ncd\nef\n"
const OTHER_ROOM = "its terminals have room for other numbers of bytes"

const [MASTER, SLAVE] = [0, 1] as const
/** The number of the first terminal that somebody makes. */
const FIRST = 0
const NAME = "/open/terminal"
const LF = 0x0a
const CR = 0x0d
const STATUS = 5 << 8
/** So much can be printed while another program types, and so much of its echo fits behind that. */
const [PRINTS, ECHO] = [RINGS.out - RINGS.echo, RINGS.echo] as const
/** The longest line that can be typed. */
const LONG = RINGS.line - 1
/** So much finished input there may be. */
const READABLE = 12_288
/** Behind the memory of the program. */
const OUTSIDE: At = { at: -8 }
const number = (value: number): At => ({ at: value })
const wordOf = (value: number): Uint8Array => new Uint8Array(Int32Array.of(value).buffer)

const ioctl = (p: Program, fd: number, request: Ioctl, arg?: Given): Answer =>
  p.call("tty_ioctl", fd, request, arg)
const openMaster = (p: Program, flags = 0, out?: Given): Answer => p.call("tty_openpt", flags, out)
const openPeer = (p: Program, fd: number, flags = 0, out?: Given): Answer =>
  p.call("tty_open_peer", fd, flags, out)
/** The caller leads a session of its own. Every user does from the beginning, and no child. */
function lead(p: Program): void {
  if (p.call("getsid", 0) !== p.task.pid) p.call("setsid")
}
/** The caller leads a session of its own, and the new terminal is its. */
function terminal(p: Program, flags = 0): void {
  lead(p)
  openMaster(p)
  ioctl(p, MASTER, Ioctl.TIOCSPTLCK, wordOf(0))
  openPeer(p, MASTER, flags)
}
/** The same, but the terminal belongs to no session. */
const strange = (p: Program): void => terminal(p, PtyFlag.NOCTTY)
/** The same, and it has a name. */
function named(p: Program): void {
  strange(p)
  p.world.root.device(NAME, PTY_MAJOR + FIRST)
}
const openNamed = (p: Program): Answer => open(p, NAME)
const lock = (p: Program): Answer => ioctl(p, MASTER, Ioctl.TIOCSPTLCK, wordOf(1))
const type = (p: Program, keys: string): Answer => p.writeText(MASTER, keys)
const print = (p: Program, what: string): Answer => p.writeText(SLAVE, what)
interface Changes {
  readonly input?: number
  readonly output?: number
  readonly local?: number
  readonly keys?: Readonly<Partial<Record<Cc, number>>>
}
/** The settings that the terminal has, with these changes. Each word of `Changes` turns its bits over. */
function settings(
  p: Program,
  { input = 0, output = 0, local = 0, keys = {} }: Changes,
): Uint8Array {
  ioctl(p, SLAVE, Ioctl.TCGETS)
  const words = Int32Array.from({ length: TermiosWord.WORDS }, (_, index) => p.word(index))
  words[TermiosWord.IFLAG]! ^= input
  words[TermiosWord.OFLAG]! ^= output
  words[TermiosWord.LFLAG]! ^= local
  const bytes = new Uint8Array(words.buffer)
  for (const [key, value] of Object.entries(keys)) bytes[CC_BYTE + Number(key)] = value
  return bytes
}
const set = (p: Program, changes: Changes, request = Ioctl.TCSETS): Answer =>
  ioctl(p, SLAVE, request, settings(p, changes))
const flow = (p: Program, call: FlowCall): Answer => ioctl(p, SLAVE, Ioctl.TCXONC, number(call))
/** Somebody else has begun a `write` that is longer than there is room for. */
function printsMuch(p: Program): void {
  strange(p)
  type(p, "input\r")
  as(p, child(p), () => p.write(SLAVE, 40_000))
}
const raw = (p: Program, least = 1, tenths = 0): Answer =>
  set(p, {
    input: Iflag.ICRNL,
    output: Oflag.OPOST,
    local: Lflag.ICANON | Lflag.ECHO | Lflag.ISIG | Lflag.IEXTEN,
    keys: { [Cc.MIN]: least, [Cc.TIME]: tenths },
  })
/** Much goes through this at once, and otherwise byte by byte. */
function strangeAndRaw(p: Program): void {
  strange(p)
  raw(p)
}
/** Room for less than one step of a long write. */
function withLittleRoom(p: Program): void {
  strangeAndRaw(p)
  p.write(SLAVE, PRINTS - 5000)
}
/** Linux makes some room a moment after it was full, until nothing can go on to the master. */
function staysFull(p: Program): void {
  for (let i = 0; i < 6; i++) p.write(SLAVE, 40_000)
}
/** As much is printed as there is room for, and behind it `left` more bytes of echo fit. What was typed for that is gone. */
function fill(p: Program, left = 0): void {
  p.write(SLAVE, PRINTS)
  for (let rest = ECHO - left; rest > 0; rest -= LONG) {
    type(p, "e".repeat(Math.min(rest, LONG)))
    ioctl(p, SLAVE, Ioctl.TCFLSH, number(Flush.INPUT))
  }
}
/** There is no room for any echo. */
function fullOutput(p: Program): void {
  terminal(p)
  isOwn(p, Signal.INT, SignalMode.HANDLE)
  fill(p)
}
/** A child in a group of its own, in the background. The next calls are the child's. */
function inBackground(p: Program): void {
  const child = p.fork()
  if (typeof child === "number") throw new Error(`no child: ${child}`)
  p.as(child)
  p.call("setpgid", 0, 0)
}
/** A child, of the same group. */
function child(p: Program): Exclude<ReturnType<Program["fork"]>, number> {
  const made = p.fork()
  if (typeof made === "number") throw new Error(`no child: ${made}`)
  return made
}
const isOwn = (p: Program, signal: number, mode: SignalMode): unknown =>
  p.call("signal", signal, mode)
const end = (p: Program): void => p.end(p.task.slot, STATUS)
/** The caller gets a terminal of the page as descriptor 0. */
function ofPage(p: Program): void {
  lead(p)
  page.makeForPage(p.kernel, p.task.slot)
}
/** What the page does while somebody else has the lock: it changes a word, or types, and leaves a note. */
const pageAsks = (p: Program, word: number, value: number): void =>
  page.pageAsks(p.kernel, FIRST, word, value)
function pageTypes(p: Program, keys: string): void {
  page.typesUnseen(p.kernel, FIRST, new TextEncoder().encode(keys))
  page.leaveNote(p.kernel, FIRST)
}

const endInput = (p: Program): void => page.endInput(p.kernel, FIRST)

type Child = ReturnType<typeof child>
/** A child waits for a line, and now there is one. It hasn't looked yet. */
function firstInLine(p: Program): void {
  terminal(p)
  as(p, child(p), () => p.read(SLAVE, 100))
  type(p, "one\r")
}
/** The first thread of `task` has left, and the only other one has nobody who begins it. So a signal ends the process at once. */
function leavesOne(p: Program, task: Child): void {
  as(p, task, () => thread(p, false))
  p.end(task.slot, THREAD_OVER)
}
/** A Worker that was told to stop and may still write. */
const CONDEMNED = 9
/** Its second thread has asked for another program. That waits for the Worker of the first one. */
function waitsForNext(p: Program, task: Child): void {
  const { kernel } = p
  as(p, task, () => {
    const second = thread(p)
    const job = { kind: Job.Exec, module: 0, block: 0, value: 0, bytes: 0, arena: 0, from: 0 }
    p.world.programs.replace(second, job, {
      path: "/bin/next",
      args: new Uint8Array(3),
      name: "next",
    })
    p.setProcessWord(task.slot, P.Worker, CONDEMNED)
    kernel.condemn(CONDEMNED)
    p.end(second, 0)
  })
}
/** The caller has only the master, and a child leads the session of the terminal. Then `leaves` says what becomes of the child. */
function ledByChild(p: Program, leaves: (p: Program, task: Child) => void): void {
  openMaster(p)
  ioctl(p, MASTER, Ioctl.TIOCSPTLCK, wordOf(0))
  const leader = child(p)
  as(p, leader, () => {
    lead(p)
    openPeer(p, MASTER)
    close(p, MASTER)
  })
  leaves(p, leader)
}

const OPENING: Cases = {
  "make a terminal": { call: (p) => openMaster(p) },
  "make a terminal, and name no place for its descriptor": {
    call: (p) => openMaster(p, 0, OUTSIDE),
  },
  "open the other side, and name no place for its descriptor": {
    prepare: (p) => openMaster(p),
    call: (p) => openPeer(p, MASTER, 0, OUTSIDE),
  },
  "make a terminal, and all is taken": {
    unlikeLinux: "there can be more terminals",
    prepare: (p) => {
      for (let made = 0; made < 40; made++) if (openMaster(p) !== 0) return
    },
    call: (p) => openMaster(p),
  },
  "make a terminal that closes at exec and never waits": {
    call: (p) => openMaster(p, PtyFlag.CLOEXEC | PtyFlag.NONBLOCK),
  },
  "make a terminal without a free descriptor": {
    prepare: (p) => {
      open(p, "/etc")
      p.setProcessWord(p.task.slot, P.FileLimit, 1)
    },
    call: (p) => openMaster(p),
  },
  "open the other side of a new terminal, which is locked": {
    prepare: (p) => openMaster(p),
    call: (p) => openPeer(p, MASTER),
  },
  "open the other side, by a call": {
    prepare: (p) => {
      lead(p)
      openMaster(p)
      ioctl(p, MASTER, Ioctl.TIOCSPTLCK, wordOf(0))
    },
    call: (p) => openPeer(p, MASTER),
  },
  "open the other side, by a request": {
    prepare: (p) => {
      lead(p)
      openMaster(p)
      ioctl(p, MASTER, Ioctl.TIOCSPTLCK, wordOf(0))
    },
    call: (p) => ioctl(p, MASTER, Ioctl.TIOCGPTPEER, number(PtyFlag.CLOEXEC)),
  },
  "open the other side, and it stays nobody's": {
    prepare: (p) => {
      lead(p)
      openMaster(p)
      ioctl(p, MASTER, Ioctl.TIOCSPTLCK, wordOf(0))
    },
    call: (p) => openPeer(p, MASTER, PtyFlag.NOCTTY | PtyFlag.NONBLOCK),
  },
  "open the other side of a terminal that is somebody else's": {
    prepare: (p) => {
      terminal(p)
      p.as(child(p))
      lead(p)
    },
    call: (p) => openPeer(p, MASTER),
  },
  "open the other side only to read": {
    prepare: (p) => {
      openMaster(p)
      ioctl(p, MASTER, Ioctl.TIOCSPTLCK, wordOf(0))
    },
    call: (p) => ioctl(p, MASTER, Ioctl.TIOCGPTPEER, number(PtyFlag.RDONLY)),
  },
  "open the other side only to write": {
    prepare: (p) => {
      openMaster(p)
      ioctl(p, MASTER, Ioctl.TIOCSPTLCK, wordOf(0))
    },
    // Who gets a terminal for the session without `NOCTTY` is in `core/repaired.ts`.
    call: (p) => openPeer(p, MASTER, PtyFlag.WRONLY | PtyFlag.NOCTTY),
  },
  "open the other side in a way that there is not": {
    prepare: (p) => {
      openMaster(p)
      ioctl(p, MASTER, Ioctl.TIOCSPTLCK, wordOf(0))
    },
    call: (p) => openPeer(p, MASTER, PtyFlag.WRONLY * 2),
  },
  "make a terminal in two ways that exclude each other": {
    call: (p) => openMaster(p, PtyFlag.RDONLY | PtyFlag.WRONLY),
  },
  "open the other side without a free descriptor": {
    prepare: (p) => {
      openMaster(p)
      ioctl(p, MASTER, Ioctl.TIOCSPTLCK, wordOf(0))
      p.setProcessWord(p.task.slot, P.FileLimit, 1)
    },
    call: (p) => openPeer(p, MASTER),
  },
  "open the other side of a file": {
    prepare: (p) => open(p, "/open/a"),
    call: (p) => openPeer(p, 0),
  },
  "open the other side of what is no master": {
    prepare: terminal,
    call: (p) => openPeer(p, SLAVE),
  },
  "open the other side of nothing": { call: (p) => openPeer(p, 7) },
  "open /dev/tty": { prepare: terminal, call: (p) => open(p, "/dev/tty") },
  "open /dev/tty for writing": {
    prepare: terminal,
    call: (p) => open(p, "/dev/tty", { rights: 0x40, fdflags: 4 }),
  },
  "open /dev/tty without a terminal": { call: (p) => open(p, "/dev/tty") },
  // Here and below: a descriptor that closes is empty first, and the row of the process says what is still to be done.
  "close the other side": { isInPieces: true, prepare: strange, call: (p) => close(p, SLAVE) },
  "close the other side while somebody reads the master": {
    isInPieces: true,
    prepare: (p) => {
      strange(p)
      as(p, child(p), () => {
        close(p, SLAVE)
        p.read(MASTER, 10)
      })
    },
    call: (p) => close(p, SLAVE),
  },
  "close the master": { isInPieces: true, prepare: strange, call: (p) => close(p, MASTER) },
  "close the master while the output is stopped and half a line is typed": {
    isInPieces: true,
    prepare: (p) => {
      strange(p)
      print(p, "shown")
      flow(p, FlowCall.STOP)
      type(p, "half")
    },
    call: (p) => close(p, MASTER),
  },
  "close the master after the other side": {
    isInPieces: true,
    prepare: (p) => {
      strange(p)
      print(p, "left")
      close(p, SLAVE)
    },
    call: (p) => close(p, MASTER),
  },
  "close the master of its own terminal": {
    isInPieces: true,
    prepare: (p) => {
      isOwn(p, Signal.HUP, SignalMode.HANDLE)
      terminal(p)
    },
    call: (p) => close(p, MASTER),
  },
  "close the master while others read and write": {
    isInPieces: true,
    prepare: (p) => {
      terminal(p)
      isOwn(p, Signal.HUP, SignalMode.IGNORE)
      for (const act of [
        (): unknown => p.read(SLAVE, 10),
        (): unknown => p.write(SLAVE, PRINTS + 100),
      ])
        as(p, child(p), () => {
          close(p, MASTER)
          act()
          act()
        })
    },
    call: (p) => close(p, MASTER),
  },
}

const TYPING: Cases = {
  "type a letter": { prepare: terminal, call: (p) => type(p, "a") },
  "type a line": { prepare: terminal, call: (p) => type(p, "echo hello\r") },
  "type a line for somebody who waits": {
    prepare: (p) => {
      terminal(p)
      as(p, child(p), () => p.read(SLAVE, 100))
    },
    call: (p) => type(p, "hello\r"),
  },
  "type keys that edit": {
    prepare: terminal,
    call: (p) => type(p, "one twoo\x7f three\tx\x7f\x7f\x17\x15again \x16\x03\x01\r"),
  },
  "type and erase letters of more than one byte": {
    prepare: (p) => {
      terminal(p)
      type(p, "añ漢")
    },
    call: (p) => type(p, "\x7f\x7f漢\x17"),
  },
  "type the key for the line again": {
    prepare: (p) => {
      terminal(p)
      type(p, "some words")
    },
    call: (p) => type(p, "\x12"),
  },
  "type the key for the line again when there is no room": {
    prepare: (p) => {
      terminal(p)
      fill(p, "some words".length)
      type(p, "some words")
    },
    call: (p) => type(p, "\x12"),
  },
  "type an end of file": { prepare: terminal, call: (p) => type(p, "ab\x04\x04") },
  "type an end of file behind more than a program has room for": {
    prepare: (p) => {
      strange(p)
      set(p, { local: Lflag.ECHO })
      for (let i = 0; i < 3; i++) type(p, `${"y".repeat(4000)}\r`)
      type(p, "z".repeat(300))
    },
    call: (p) => type(p, "\x04"),
  },
  "type more than a line holds": {
    prepare: (p) => {
      terminal(p)
      type(p, "x".repeat(4090))
    },
    call: (p) => type(p, "0123456789\r"),
  },
  "type more than there is room for": {
    unlikeLinux: OTHER_ROOM,
    prepare: (p) => {
      strange(p)
      neverWaits(p, MASTER)
      for (let i = 0; i < 6; i++) type(p, `${"y".repeat(4000)}\r`)
    },
    call: (p) => type(p, "z".repeat(3000)),
  },
  "type more than fits, and wait": {
    prepare: (p) => {
      strange(p)
      neverWaits(p, MASTER)
      for (let i = 0; i < 30; i++) type(p, `${"y".repeat(1000)}\r`)
      p.call("fd_fdstat_set_flags", MASTER, 0)
    },
    call: (p) => type(p, "z"),
  },
  "type a stop key": {
    prepare: (p) => {
      terminal(p)
      set(p, { input: Iflag.IXON })
      print(p, "shown")
    },
    call: (p) => type(p, "\x13ab"),
  },
  "type more than a line holds while the output is stopped": {
    prepare: (p) => {
      terminal(p)
      set(p, { input: Iflag.IXON })
      fill(p, 10)
      type(p, `\x13${"x".repeat(4095)}`)
      p.read(MASTER, 100)
    },
    call: (p) => type(p, "yz"),
  },
  "type a key that lets go on": {
    prepare: (p) => {
      terminal(p)
      set(p, { input: Iflag.IXON })
      type(p, "\x13ab")
      print(p, "later")
    },
    call: (p) => type(p, "\x11"),
  },
  "type a key that lets go on, for somebody who waits": {
    prepare: (p) => {
      terminal(p)
      set(p, { input: Iflag.IXON })
      type(p, "\x13")
      as(p, child(p), () => p.write(SLAVE, 100))
    },
    call: (p) => type(p, "\x11"),
  },
  "type any key after a stop": {
    prepare: (p) => {
      terminal(p)
      set(p, { input: Iflag.IXON | Iflag.IXANY })
      type(p, "\x13")
      print(p, "later")
    },
    call: (p) => type(p, "q"),
  },
  "type a return when that is the interrupt": {
    prepare: (p) => {
      terminal(p)
      isOwn(p, Signal.INT, SignalMode.HANDLE)
      set(p, { keys: { [Cc.INTR]: CR } })
    },
    call: (p) => type(p, "half\rline\n"),
  },
  "type a return when a new line is the interrupt": {
    prepare: (p) => {
      terminal(p)
      isOwn(p, Signal.INT, SignalMode.HANDLE)
      set(p, { keys: { [Cc.INTR]: LF } })
    },
    call: (p) => type(p, "line\rhalf"),
  },
  "type the key that kills the line": {
    prepare: (p) => {
      terminal(p)
      type(p, "a\tbé\x01")
    },
    call: (p) => type(p, "\x15next"),
  },
  "type the key that kills the line, and the line stays on the screen": {
    prepare: (p) => {
      terminal(p)
      set(p, { local: Lflag.ECHOKE })
      type(p, "a\tbé\x01")
    },
    call: (p) => type(p, "\x15next"),
  },
  "type the key that kills the line, and there is none to wipe letters": {
    prepare: (p) => {
      terminal(p)
      set(p, { local: Lflag.ECHOE })
      type(p, "ab")
    },
    call: (p) => type(p, "\x15"),
  },
  "type and erase a tab behind what a program has printed": {
    prepare: (p) => {
      terminal(p)
      print(p, "$ ")
      type(p, "a\t")
    },
    call: (p) => type(p, "\x7f"),
  },
  "type and erase a word with an underscore": {
    prepare: (p) => {
      terminal(p)
      type(p, "one two_three")
    },
    call: (p) => type(p, "\x17"),
  },
  "type an interrupt": {
    prepare: (p) => {
      terminal(p)
      isOwn(p, Signal.INT, SignalMode.HANDLE)
      type(p, "half a li")
      print(p, "and output")
    },
    call: (p) => type(p, "\x03ne\r"),
  },
  "type an interrupt that keeps what is there": {
    prepare: (p) => {
      terminal(p)
      isOwn(p, Signal.QUIT, SignalMode.HANDLE)
      set(p, { local: Lflag.NOFLSH })
      type(p, "half a li")
    },
    call: (p) => type(p, "\x1cne\r"),
  },
  "type a key that stops a job": {
    prepare: (p) => {
      terminal(p)
      const job = child(p)
      as(p, job, () => {
        p.call("setpgid", 0, 0)
        isOwn(p, Signal.TTOU, SignalMode.IGNORE)
        ioctl(p, SLAVE, Ioctl.TIOCSPGRP, wordOf(job.pid))
      })
    },
    call: (p) => type(p, "\x1a"),
  },
  "type without echo": {
    prepare: (p) => {
      terminal(p)
      set(p, { local: Lflag.ECHO | Lflag.ECHONL })
    },
    call: (p) => type(p, "secret\r"),
  },
  "type with other settings for the input": {
    prepare: (p) => {
      terminal(p)
      set(p, {
        input: Iflag.ISTRIP | Iflag.INLCR | Iflag.IGNCR | Iflag.ICRNL,
        keys: { [Cc.EOL]: 0x3b },
      })
    },
    call: (p) => type(p, "a\r\nb;\u00e9"),
  },
  "type in raw mode": {
    prepare: (p) => {
      terminal(p)
      raw(p)
      as(p, child(p), () => p.read(SLAVE, 100))
    },
    call: (p) => type(p, "\x03\r\x7f"),
  },
  "type a byte for somebody who began to read before more were needed": {
    prepare: (p) => {
      strangeAndRaw(p)
      as(p, child(p), () => p.read(SLAVE, 100))
      set(p, { keys: { [Cc.MIN]: 5 } })
    },
    call: (p) => type(p, "a"),
  },
  "type into raw mode that is full": {
    unlikeLinux: OTHER_ROOM,
    prepare: (p) => {
      strange(p)
      raw(p)
      neverWaits(p, MASTER)
      for (let i = 0; i < 4; i++) p.write(MASTER, 5000)
    },
    call: (p) => p.write(MASTER, 5000),
  },
  "type when nobody has the other side open": {
    prepare: (p) => {
      strange(p)
      close(p, SLAVE)
    },
    call: (p) => type(p, "kept\r"),
  },
  "type nothing": { prepare: terminal, call: (p) => p.write(MASTER, 0) },
}

const READING: Cases = {
  "read a line": {
    prepare: (p) => {
      terminal(p)
      type(p, "one\rtwo\rthr")
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read a part of a line": {
    prepare: (p) => {
      terminal(p)
      type(p, "one line\r")
    },
    call: (p) => p.read(SLAVE, 2, 3),
  },
  "read the end of the file": {
    prepare: (p) => {
      terminal(p)
      type(p, "\x04next\r")
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read when there is no line": {
    prepare: (p) => {
      terminal(p)
      type(p, "half")
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read in a thread when there is no line": {
    prepare: (p) => {
      terminal(p)
      thread(p)
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read when there is nothing, without waiting": {
    prepare: (p) => {
      terminal(p)
      neverWaits(p, SLAVE)
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read a line that somebody else has waited for": {
    prepare: firstInLine,
    call: (p) => p.read(SLAVE, 100),
  },
  "read a line that somebody else has waited for, without waiting": {
    prepare: (p) => {
      firstInLine(p)
      neverWaits(p, SLAVE)
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "stop the first who waits for a line, and leave it to the next": {
    prepare: (p) => {
      firstInLine(p)
      as(p, child(p), () => p.read(SLAVE, 100))
    },
    call: (p) => p.call("kill", p.children[0]!.pid, Signal.STOP),
  },
  "look for a line again while the program is stopped": {
    prepare: (p) => {
      terminal(p)
      const task = child(p)
      as(p, task, () => p.read(SLAVE, 100))
      p.call("kill", task.pid, Signal.STOP)
      type(p, "one\r")
      p.as(task)
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read a line where nobody types any more": {
    prepare: (p) => {
      terminal(p)
      type(p, "last\rhalf")
      endInput(p)
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read where nobody ever types": {
    prepare: (p) => {
      terminal(p)
      endInput(p)
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read where nobody ever types, without waiting": {
    prepare: (p) => {
      terminal(p)
      neverWaits(p, SLAVE)
      endInput(p)
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read in raw mode where nobody ever types": {
    prepare: (p) => {
      strangeAndRaw(p)
      endInput(p)
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read less than a program wants, and nobody types any more": {
    prepare: (p) => {
      strange(p)
      raw(p, 5)
      type(p, "ab")
      endInput(p)
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read in the background where nobody ever types": {
    prepare: (p) => {
      terminal(p)
      inBackground(p)
      endInput(p)
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read no bytes": {
    prepare: (p) => {
      terminal(p)
      type(p, "a\r")
    },
    call: (p) => p.read(SLAVE, 0),
  },
  "read in raw mode": {
    prepare: (p) => {
      terminal(p)
      raw(p)
      type(p, "abcdef")
    },
    call: (p) => p.read(SLAVE, 4),
  },
  "read in raw mode until there are enough": {
    prepare: (p) => {
      terminal(p)
      raw(p, 10)
      type(p, "abcdefghij")
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read in raw mode with no least count": {
    prepare: (p) => {
      terminal(p)
      raw(p, 0)
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read much in raw mode, and let more in": {
    unlikeLinux: OTHER_ROOM,
    prepare: (p) => {
      strange(p)
      raw(p)
      neverWaits(p, MASTER)
      // As much as a program may have to read, and a few keys behind that.
      for (let i = 0; i < 3; i++) p.write(MASTER, READABLE / 3)
      p.write(MASTER, 200)
    },
    call: (p) => p.read(SLAVE, 8000),
  },
  "read in the background": {
    prepare: (p) => {
      terminal(p)
      type(p, "not yours\r")
      inBackground(p)
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read in the background, deaf to the signal": {
    prepare: (p) => {
      terminal(p)
      inBackground(p)
      isOwn(p, Signal.TTIN, SignalMode.IGNORE)
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read a terminal that is somebody else's": {
    prepare: (p) => {
      strange(p)
      type(p, "a\r")
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read after the master has gone": {
    prepare: (p) => {
      strange(p)
      type(p, "a\r")
      close(p, MASTER)
    },
    call: (p) => p.read(SLAVE, 100),
  },
  "read a side that is open for writing only": {
    prepare: (p) => {
      terminal(p)
      open(p, "/dev/tty", { rights: 0x40 })
    },
    call: (p) => p.read(2, 100),
  },
  "read the master": {
    prepare: (p) => {
      terminal(p)
      print(p, "one\ntwo\n")
    },
    call: (p) => p.read(MASTER, 5, 100),
  },
  "read the master when nobody has had the other side yet": {
    prepare: (p) => openMaster(p),
    call: (p) => p.read(MASTER, 10),
  },
  "read the master when there is nothing": { prepare: terminal, call: (p) => p.read(MASTER, 10) },
  "read the master, and let somebody print": {
    unlikeLinux: OTHER_ROOM,
    prepare: (p) => {
      strange(p)
      p.write(SLAVE, PRINTS)
      as(p, child(p), () => p.write(SLAVE, 100))
    },
    call: (p) => p.read(MASTER, 8000),
  },
  "read the master after the other side has gone": {
    prepare: (p) => {
      strange(p)
      close(p, SLAVE)
    },
    call: (p) => p.read(MASTER, 10),
  },
}

const PRINTING: Cases = {
  "print a word": { prepare: terminal, call: (p) => print(p, "word") },
  "print lines and tabs": { prepare: terminal, call: (p) => print(p, "a\tb\nc\r\x1b[1mé\b\n") },
  "print nothing": { prepare: terminal, call: (p) => p.write(SLAVE, 0) },
  "print for somebody who looks": {
    prepare: (p) => {
      terminal(p)
      as(p, child(p), () => p.read(MASTER, 10))
    },
    call: (p) => print(p, "look\n"),
  },
  "print as it is": {
    prepare: (p) => {
      terminal(p)
      raw(p)
    },
    call: (p) => p.write(SLAVE, 3000),
  },
  "print with other settings for the output": {
    prepare: (p) => {
      terminal(p)
      set(p, { output: Oflag.ONLCR | Oflag.OCRNL | Oflag.ONOCR | Oflag.ONLRET })
    },
    call: (p) => print(p, "\ra\rb\nc"),
  },
  "print much": { prepare: strangeAndRaw, call: (p) => p.write(SLAVE, 5000) },
  "print more than there is room for": {
    prepare: withLittleRoom,
    call: (p) => p.write(SLAVE, 8000),
  },
  "print more than there is room for, without waiting": {
    unlikeLinux: OTHER_ROOM,
    linuxVaries: { takesOf: 8000 },
    prepare: (p) => {
      withLittleRoom(p)
      neverWaits(p, SLAVE)
    },
    call: (p) => p.write(SLAVE, 8000),
  },
  "print lines where there is little room": {
    unlikeLinux: OTHER_ROOM,
    linuxVaries: { takesOf: SOME_LINES.length },
    prepare: (p) => {
      strangeAndRaw(p)
      neverWaits(p, SLAVE)
      p.write(SLAVE, PRINTS - 11)
      set(p, { output: Oflag.OPOST })
    },
    call: (p) => print(p, SOME_LINES),
  },
  "print when it is full, without waiting": {
    prepare: (p) => {
      strange(p)
      neverWaits(p, SLAVE)
      staysFull(p)
    },
    call: (p) => print(p, "no"),
  },
  "print while it is stopped": {
    prepare: (p) => {
      terminal(p)
      set(p, { input: Iflag.IXON })
      type(p, "\x13")
    },
    call: (p) => print(p, "later"),
  },
  "print while somebody else does": {
    prepare: (p) => {
      strange(p)
      as(p, child(p), () => p.write(SLAVE, 40_000))
      p.read(MASTER, 30_000)
    },
    call: (p) => print(p, "between"),
  },
  "print over the end of the ring": {
    prepare: (p) => {
      strange(p)
      raw(p)
      // In pieces, since not every terminal has room for all of it.
      for (let i = 0; i < 10; i++) {
        p.write(SLAVE, 3000)
        for (let got = 0; got < 3000; got += p.word()) p.read(MASTER, 3000)
      }
    },
    call: (p) => p.write(SLAVE, 6000),
  },
  "print in the background": {
    prepare: (p) => {
      terminal(p)
      inBackground(p)
    },
    call: (p) => print(p, "it may"),
  },
  "print in the background, where that stops": {
    prepare: (p) => {
      terminal(p)
      set(p, { local: Lflag.TOSTOP })
      inBackground(p)
    },
    call: (p) => print(p, "it may not"),
  },
  "print after the master has gone": {
    prepare: (p) => {
      strange(p)
      close(p, MASTER)
    },
    call: (p) => print(p, "for nobody"),
  },
  "print while half a line is typed, and interrupt it": {
    prepare: (p) => {
      terminal(p)
      isOwn(p, Signal.INT, SignalMode.HANDLE)
      type(p, "ab")
      print(p, "out")
      type(p, "cd")
    },
    call: (p) => type(p, "\x03"),
  },
}

/** The settings that a case has got ready, for a call that is made without another one before it. */
const prepared = new WeakMap<object, Uint8Array>()
const keep = (p: Program, changes: Changes): void =>
  void prepared.set(p.memory, settings(p, changes))
const kept = (p: Program): Uint8Array => prepared.get(p.memory)!
const windowOf = (...sizes: readonly number[]): Uint8Array =>
  new Uint8Array(Uint16Array.from(sizes).buffer)

const SETTING: Cases = {
  "ask for the settings": { prepare: terminal, call: (p) => ioctl(p, SLAVE, Ioctl.TCGETS) },
  "ask the master for the settings": {
    prepare: terminal,
    call: (p) => ioctl(p, MASTER, Ioctl.TCGETS),
  },
  "ask for the settings at a place that is not there": {
    prepare: terminal,
    call: (p) => ioctl(p, SLAVE, Ioctl.TCGETS, OUTSIDE),
  },
  "set from a place that is not there": {
    prepare: terminal,
    call: (p) => ioctl(p, SLAVE, Ioctl.TCSETS, OUTSIDE),
  },
  "turn to raw mode with half a line": {
    prepare: (p) => {
      terminal(p)
      type(p, "one\rhalf")
      keep(p, { local: Lflag.ICANON | Lflag.ECHO })
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TCSETS, kept(p)),
  },
  "turn to raw mode right behind a quote": {
    prepare: (p) => {
      terminal(p)
      type(p, "ab\x16")
      keep(p, { local: Lflag.ICANON | Lflag.ECHO })
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TCSETS, kept(p)),
  },
  "turn to line mode with bytes that nobody has read": {
    prepare: (p) => {
      terminal(p)
      raw(p)
      type(p, "some\rbytes")
      keep(p, { local: Lflag.ICANON | Lflag.ECHO })
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TCSETSW, kept(p)),
  },
  "set, and throw the input away": {
    prepare: (p) => {
      terminal(p)
      type(p, "one\rhalf")
      keep(p, { local: Lflag.ECHO })
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TCSETSF, kept(p)),
  },
  "set so that output that is stopped goes on": {
    prepare: (p) => {
      terminal(p)
      set(p, { input: Iflag.IXON })
      type(p, "\x13")
      print(p, "later")
      keep(p, { input: Iflag.IXON })
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TCSETS, kept(p)),
  },
  "set in the background": {
    prepare: (p) => {
      terminal(p)
      inBackground(p)
      keep(p, { local: Lflag.ECHO })
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TCSETS, kept(p)),
  },
  "throw the input away": {
    prepare: (p) => {
      terminal(p)
      type(p, "one\rhalf")
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TCFLSH, number(Flush.INPUT)),
  },
  "throw the output away, for somebody who waits": {
    prepare: (p) => {
      strange(p)
      p.write(SLAVE, PRINTS)
      as(p, child(p), () => p.write(SLAVE, 100))
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TCFLSH, number(Flush.OUTPUT)),
  },
  "throw both away": {
    prepare: (p) => {
      terminal(p)
      type(p, "one\rhalf")
      print(p, "output")
    },
    call: (p) => ioctl(p, MASTER, Ioctl.TCFLSH, number(Flush.BOTH)),
  },
  "throw away what there is not": {
    prepare: terminal,
    call: (p) => ioctl(p, SLAVE, Ioctl.TCFLSH, number(3)),
  },
  "send a break": { prepare: terminal, call: (p) => ioctl(p, SLAVE, Ioctl.TCSBRK, number(1)) },
  "ask for a flow that there is not": {
    prepare: terminal,
    call: (p) => ioctl(p, SLAVE, Ioctl.TCXONC, number(4)),
  },
  "ask the master for a flow": {
    prepare: terminal,
    call: (p) => ioctl(p, MASTER, Ioctl.TCXONC, number(FlowCall.STOP)),
  },
  "stop the output by a call": {
    prepare: (p) => {
      terminal(p)
      type(p, "echo")
    },
    call: (p) => flow(p, FlowCall.STOP),
  },
  "stop the output by a call after a key has": {
    prepare: (p) => {
      terminal(p)
      set(p, { input: Iflag.IXON })
      type(p, "a\x13bc")
    },
    call: (p) => flow(p, FlowCall.STOP),
  },
  "type the start key when a call has stopped the output": {
    prepare: (p) => {
      terminal(p)
      set(p, { input: Iflag.IXON })
      flow(p, FlowCall.STOP)
      type(p, "a")
    },
    call: (p) => type(p, "\x11b"),
  },
  "type an interrupt when a call has stopped the output and it is full": {
    prepare: (p) => {
      strange(p)
      fill(p, 1)
      flow(p, FlowCall.STOP)
    },
    call: (p) => type(p, "ab\x03c"),
  },
  "type an interrupt when nobody has read what is printed": {
    prepare: fullOutput,
    call: (p) => type(p, "\x03c"),
  },
  "type an interrupt behind keys whose echo has no room": {
    prepare: fullOutput,
    call: (p) => type(p, "a\x16\x03\r\x03c"),
  },
  "type an interrupt behind a quote, when nobody has read what is printed": {
    prepare: fullOutput,
    call: (p) => type(p, "\x16a\x03c"),
  },
  "type an interrupt behind a quoted key whose echo has no room": {
    prepare: (p) => {
      terminal(p)
      isOwn(p, Signal.INT, SignalMode.HANDLE)
      fill(p, 2)
    },
    call: (p) => type(p, "\x16a\x03c"),
  },
  "type a quoted interrupt when nobody has read what is printed": {
    prepare: fullOutput,
    call: (p) => type(p, "a\x16\x03c"),
  },
  "type an interrupt that keeps what is there, when nobody has read it": {
    prepare: (p) => {
      terminal(p)
      isOwn(p, Signal.INT, SignalMode.HANDLE)
      fill(p)
      set(p, { local: Lflag.NOFLSH })
    },
    call: (p) => type(p, "\x03a\x03"),
  },
  "type an interrupt in raw mode, when nobody has read what is printed": {
    prepare: (p) => {
      terminal(p)
      isOwn(p, Signal.INT, SignalMode.HANDLE)
      fill(p)
      set(p, { local: Lflag.ICANON })
    },
    call: (p) => type(p, "a\x16\x03c"),
  },
  "type an interrupt behind more than a program has room for": {
    prepare: (p) => {
      terminal(p)
      isOwn(p, Signal.INT, SignalMode.HANDLE)
      set(p, { local: Lflag.ICANON | Lflag.ECHO })
      for (let i = 0; i < 3; i++) type(p, "x".repeat(5000))
    },
    call: (p) => type(p, "\x03"),
  },
  "set without a stop key when a call has stopped the output": {
    prepare: (p) => {
      terminal(p)
      set(p, { input: Iflag.IXON })
      flow(p, FlowCall.STOP)
    },
    call: (p) => set(p, { input: Iflag.IXON }),
  },
  "start the output that a call has stopped, for somebody who waits": {
    prepare: (p) => {
      strange(p)
      flow(p, FlowCall.STOP)
      type(p, "echo")
      as(p, child(p), () => p.write(SLAVE, 100))
    },
    call: (p) => flow(p, FlowCall.START),
  },
  "start the output that a key has stopped, which changes nothing": {
    prepare: (p) => {
      terminal(p)
      set(p, { input: Iflag.IXON })
      type(p, "\x13a")
    },
    call: (p) => flow(p, FlowCall.START),
  },
  "send the stop key to the other side": {
    prepare: (p) => {
      strange(p)
      as(p, child(p), () => p.read(MASTER, 10))
    },
    call: (p) => flow(p, FlowCall.SEND_STOP),
  },
  "send a start key that there is not": {
    prepare: (p) => {
      terminal(p)
      set(p, { keys: { [Cc.START]: 0 } })
    },
    call: (p) => flow(p, FlowCall.SEND_START),
  },
  "send the start key when it is full": {
    prepare: (p) => {
      strange(p)
      fill(p)
    },
    call: (p) => flow(p, FlowCall.SEND_START),
  },
  "send the start key while somebody else prints": {
    prepare: printsMuch,
    call: (p) => flow(p, FlowCall.SEND_START),
  },
  "set at once while somebody else prints": {
    prepare: printsMuch,
    call: (p) => set(p, { output: Oflag.OPOST }),
  },
  "set once the output is written, while somebody else prints": {
    prepare: printsMuch,
    call: (p) => set(p, { output: Oflag.OPOST }, Ioctl.TCSETSW),
  },
  "set on the master once the output is written, while somebody else prints": {
    prepare: printsMuch,
    call: (p) => ioctl(p, MASTER, Ioctl.TCSETSF, settings(p, { output: Oflag.OPOST })),
  },
  "ask what a terminal does not know": {
    prepare: terminal,
    call: (p) => ioctl(p, SLAVE, 0x5499 as Ioctl),
  },
  "ask what a terminal does not know, in the background": {
    prepare: (p) => {
      terminal(p)
      inBackground(p)
    },
    call: (p) => ioctl(p, SLAVE, 0x5499 as Ioctl),
  },
  "ask a terminal whose master has gone": {
    prepare: (p) => {
      isOwn(p, Signal.HUP, SignalMode.HANDLE)
      terminal(p)
      close(p, MASTER)
    },
    call: (p) =>
      [Ioctl.TCGETS, Ioctl.TIOCGWINSZ, Ioctl.TIOCGPGRP, Ioctl.TIOCSPGRP, Ioctl.FIONREAD]
        .map((request) => ioctl(p, SLAVE, request, new Uint8Array(CC_BYTE * 3)))
        .concat(ioctl(p, SLAVE, Ioctl.TCFLSH, number(Flush.BOTH)))
        .join(),
  },
  "ask what is no terminal": {
    prepare: (p) => pipe(p),
    call: (p) => ioctl(p, 0, Ioctl.TCGETS),
  },
  "ask nothing": { call: (p) => ioctl(p, 9, Ioctl.TCGETS) },
  "ask a file whether it is a terminal": {
    prepare: (p) => open(p, "/etc/passwd"),
    call: (p) => ioctl(p, 0, Ioctl.TCGETS),
  },
  "ask a pipe whether it is a terminal": {
    prepare: (p) => pipe(p),
    call: (p) => ioctl(p, 0, Ioctl.TIOCGWINSZ),
  },
  "ask for the size": { prepare: terminal, call: (p) => ioctl(p, SLAVE, Ioctl.TIOCGWINSZ) },
  "set the size": {
    prepare: (p) => {
      terminal(p)
      isOwn(p, Signal.WINCH, SignalMode.HANDLE)
    },
    call: (p) => ioctl(p, MASTER, Ioctl.TIOCSWINSZ, windowOf(50, 132, 800, 600)),
  },
  "set the size in the background": {
    prepare: (p) => {
      terminal(p)
      inBackground(p)
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCSWINSZ, windowOf(50, 132, 800, 600)),
  },
  "set the size that it has": {
    prepare: (p) => {
      terminal(p)
      isOwn(p, Signal.WINCH, SignalMode.HANDLE)
      ioctl(p, SLAVE, Ioctl.TIOCSWINSZ, windowOf(50, 132, 800, 600))
      p.call("claim_signal")
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCSWINSZ, windowOf(50, 132, 800, 600)),
  },
  "ask how much there is to read": {
    prepare: (p) => {
      terminal(p)
      type(p, "one\rtwo\rhalf")
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.FIONREAD),
  },
  "ask the master how much there is to read": {
    prepare: (p) => {
      terminal(p)
      print(p, "one\n")
    },
    call: (p) => ioctl(p, MASTER, Ioctl.FIONREAD),
  },
  "open a terminal by its name": { prepare: named, call: openNamed },
  "open a terminal by its name while it is locked": {
    prepare(p) {
      named(p)
      lock(p)
    },
    call: openNamed,
  },
  "open a terminal by its name whose master has gone": {
    prepare(p) {
      named(p)
      close(p, MASTER)
    },
    call: openNamed,
  },
  "open a terminal by its name that was locked when its master went": {
    prepare(p) {
      named(p)
      lock(p)
      close(p, MASTER)
    },
    call: openNamed,
  },
  "open a terminal by its name that nobody has": {
    prepare(p) {
      named(p)
      close(p, MASTER)
      close(p, SLAVE)
    },
    call: openNamed,
  },
  "ask for the number of a terminal": {
    prepare: terminal,
    call: (p) => ioctl(p, MASTER, Ioctl.TIOCGPTN),
  },
  "ask for the number on the other side": {
    prepare: terminal,
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCGPTN),
  },
  "lock a terminal": {
    prepare: terminal,
    call: (p) => ioctl(p, MASTER, Ioctl.TIOCSPTLCK, wordOf(1)),
  },
  "ask whether it is locked": {
    prepare: openMaster,
    call: (p) => ioctl(p, MASTER, Ioctl.TIOCGPTLCK),
  },
}

const SESSIONS: Cases = {
  "ask for the group in the foreground": {
    prepare: terminal,
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCGPGRP),
  },
  "ask for the group of somebody else's terminal": {
    prepare: strange,
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCGPGRP),
  },
  "ask the master for the group": {
    prepare: terminal,
    call: (p) => ioctl(p, MASTER, Ioctl.TIOCGPGRP),
  },
  "ask for the session": { prepare: terminal, call: (p) => ioctl(p, SLAVE, Ioctl.TIOCGSID) },
  "ask the master for the session": {
    prepare: terminal,
    call: (p) => ioctl(p, MASTER, Ioctl.TIOCGSID),
  },
  "ask the master for the session when there is none": {
    prepare: strange,
    call: (p) => ioctl(p, MASTER, Ioctl.TIOCGSID),
  },
  "put another group into the foreground": {
    prepare: (p) => {
      terminal(p)
      const job = child(p)
      as(p, job, () => p.call("setpgid", 0, 0))
      as(p, child(p), () => p.read(SLAVE, 10))
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCSPGRP, wordOf(p.children[0]!.pid)),
  },
  "put a group that is not there into the foreground": {
    prepare: terminal,
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCSPGRP, wordOf(4000)),
  },
  "put no group into the foreground": {
    prepare: terminal,
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCSPGRP, wordOf(-1)),
  },
  "put the group 0 into the foreground": {
    prepare: terminal,
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCSPGRP, wordOf(0)),
  },
  "put a group of another session into the foreground": {
    prepare: (p) => {
      terminal(p)
      as(p, child(p), () => p.call("setsid"))
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCSPGRP, wordOf(p.children[0]!.pid)),
  },
  "take the foreground in the background, and nobody looks after the group": {
    prepare: (p) => {
      p.as(child(p))
      terminal(p)
      inBackground(p)
      const job = child(p)
      end(p)
      p.as(job)
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCSPGRP, wordOf(p.task.pid)),
  },
  "take the foreground in the background": {
    prepare: (p) => {
      terminal(p)
      inBackground(p)
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCSPGRP, wordOf(p.task.pid)),
  },
  "take the foreground, deaf to the signal": {
    prepare: (p) => {
      terminal(p)
      inBackground(p)
      isOwn(p, Signal.TTOU, SignalMode.IGNORE)
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCSPGRP, wordOf(p.task.pid)),
  },
  "make it the terminal of the session": {
    prepare: strange,
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCSCTTY, number(0)),
  },
  "make it the terminal of a session that has one": {
    prepare: (p) => {
      terminal(p)
      openMaster(p)
      ioctl(p, 2, Ioctl.TIOCSPTLCK, wordOf(0))
      openPeer(p, 2, PtyFlag.NOCTTY)
    },
    call: (p) => ioctl(p, 3, Ioctl.TIOCSCTTY, number(0)),
  },
  "give the terminal of the session up": {
    prepare: (p) => {
      isOwn(p, Signal.HUP, SignalMode.IGNORE)
      terminal(p)
      child(p)
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCNOTTY, number(0)),
  },
  "give the terminal up in a child": {
    prepare: (p) => {
      terminal(p)
      p.as(child(p))
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCNOTTY, number(0)),
  },
  "give up the terminal of somebody else": {
    prepare: strange,
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCNOTTY, number(0)),
  },
}

/** The first ones of a terminal of the page leave a note, and whoever has the lock next does the rest. */
const PAGE: Cases = {
  "print on the page's terminal": {
    prepare: ofPage,
    call: (p) => p.writeText(0, "for the page\n"),
  },
  "print where the page has asked for a size": {
    prepare: (p) => {
      isOwn(p, Signal.WINCH, SignalMode.HANDLE)
      ofPage(p)
      pageAsks(p, Y.AskedSize, (50 << 16) | 133)
    },
    call: (p) => p.writeText(0, "x"),
  },
  "print where the page has asked for the end": {
    prepare: (p) => {
      isOwn(p, Signal.HUP, SignalMode.HANDLE)
      ofPage(p)
      pageAsks(p, Y.AskedEnd, 1)
    },
    call: (p) => p.writeText(0, "x"),
  },
  "look after a terminal whose last writer was lost before it said what can be read": {
    prepare: (p) => {
      ofPage(p)
      p.writeText(0, "lost")
      pageAsks(p, T.Rules + L.Shown, 0)
    },
    call: pipe,
  },
  "throw away what the page has typed just now, with an interrupt in it": {
    prepare: (p) => {
      isOwn(p, Signal.INT, SignalMode.HANDLE)
      ofPage(p)
      pageTypes(p, "lost\x03kept?")
    },
    call: (p) => ioctl(p, 0, Ioctl.TCFLSH, number(Flush.INPUT)),
  },
  "read what the page has typed just now": {
    prepare: (p) => {
      ofPage(p)
      pageTypes(p, "line\r")
    },
    call: (p) => p.read(0, 100),
  },
}

/** A signal ends this child of the caller at once, and it has a file open that has no name any more. */
function endsWithDeleted(p: Program, leader: Child): void {
  as(p, leader, () => {
    open(p, "/open/a")
    unlink(p, "/open/a")
  })
  leavesOne(p, leader)
}

/** A child in the Worker that the page gives up. */
function childInLost(p: Program): Child {
  const made = p.fork(GONE)
  if (typeof made === "number") throw new Error(`no child: ${made}`)
  return made
}
/** The caller leads the session of the terminal, and the only master is in a Worker that is lost. */
function masterInLost(p: Program): void {
  terminal(p)
  isOwn(p, Signal.HUP, SignalMode.HANDLE)
  childInLost(p)
  close(p, MASTER)
}
/** The leader of the session is in a Worker that is lost, and in the middle of a long write. Its child waits to print too. */
function leaderInLost(p: Program): void {
  openMaster(p)
  ioctl(p, MASTER, Ioctl.TIOCSPTLCK, wordOf(0))
  as(p, childInLost(p), () => {
    lead(p)
    openPeer(p, MASTER)
    const other = child(p)
    p.write(SLAVE, 40_000)
    as(p, other, () => print(p, "next"))
  })
}
const giveUp = (p: Program): void => p.kernel.condemn(GONE)
const bury = async (p: Program): Promise<string> => JSON.stringify(await p.kernel.recover(GONE))

const LOST: Cases = {
  "tell a Worker to stop that has the last master": {
    isInPieces: true,
    buries: GONE,
    prepare: masterInLost,
    call: giveUp,
  },
  "bury a Worker that has the last master": {
    isInPieces: true,
    buries: GONE,
    prepare: masterInLost,
    call: bury,
  },
  "tell a Worker to stop that has the leader, who prints": {
    isInPieces: true,
    buries: GONE,
    prepare: leaderInLost,
    call: giveUp,
  },
  "bury a Worker that has the leader, who prints": {
    isInPieces: true,
    buries: GONE,
    prepare: leaderInLost,
    call: bury,
  },
  "bury a Worker that was looking after a terminal, and its note is gone": {
    isInPieces: true,
    buries: GONE,
    prepare: (p) => {
      ofPage(p)
      isOwn(p, Signal.HUP, SignalMode.HANDLE)
      pageTypes(p, "keys\r")
      pageAsks(p, Y.AskedEnd, 1)
      p.world.words[G.Notes] = 0
    },
    call: bury,
  },
}

const ENDS: Cases = {
  "end of the leader of a terminal's session": {
    isLost: true,
    prepare: (p) => {
      lead(p)
      terminal(p)
      child(p)
    },
    call: end,
  },
  "end of the last that has the master of its own terminal": {
    isLost: true,
    prepare: (p) => terminal(p),
    call: end,
  },
  "end of the last master, which ends the leader at once": {
    isLost: true,
    prepare: (p) => ledByChild(p, leavesOne),
    call: end,
  },
  "end of the last master, which ends a leader that waits for its next program": {
    isLost: true,
    prepare: (p) => ledByChild(p, waitsForNext),
    call: end,
  },
  "type what ends the only one who has the other side": {
    isInPieces: true,
    prepare: (p) => ledByChild(p, leavesOne),
    call: (p) => type(p, "a\x03b"),
  },
  // The file is freed after the call, by whoever looks after the terminal.
  "type what ends somebody with the last use of a deleted file": {
    isInPieces: true,
    prepare: (p) => ledByChild(p, endsWithDeleted),
    call: (p) => type(p, "a\x03b"),
  },
  "keys of the page that end somebody with the last use of a deleted file": {
    isInPieces: true,
    prepare: (p) => {
      const leader = child(p)
      as(p, leader, () => ofPage(p))
      endsWithDeleted(p, leader)
      pipe(p)
      pageTypes(p, "a\x03b")
    },
    call: (p) => p.write(1, 1),
  },
  "give up the terminal, which ends somebody with the last use of a deleted file": {
    isInPieces: true,
    prepare: (p) => {
      isOwn(p, Signal.HUP, SignalMode.IGNORE)
      terminal(p)
      const other = child(p)
      as(p, other, () => isOwn(p, Signal.HUP, SignalMode.DEFAULT))
      endsWithDeleted(p, other)
    },
    call: (p) => ioctl(p, SLAVE, Ioctl.TIOCNOTTY, number(0)),
  },
  "hang-up of the page that ends the leader at once": {
    isInPieces: true,
    prepare: (p) => {
      const leader = child(p)
      as(p, leader, () => ofPage(p))
      leavesOne(p, leader)
      pipe(p)
      pageAsks(p, Y.AskedEnd, 1)
    },
    call: (p) => p.write(1, 1),
  },
  "end of somebody who has both sides": { isLost: true, prepare: (p) => strange(p), call: end },
  "end of somebody who prints": {
    isLost: true,
    prepare: (p) => {
      strange(p)
      p.write(SLAVE, 40_000)
    },
    call: end,
  },
}
export const TERMINAL_CASES: Cases = joined(
  OPENING,
  TYPING,
  READING,
  PRINTING,
  SETTING,
  SESSIONS,
  PAGE,
  LOST,
  ENDS,
)
