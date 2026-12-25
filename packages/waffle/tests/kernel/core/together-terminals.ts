/** Random programs that work with terminals, for `together.ts`. */
import { FILE_ACCESS, Signal } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { Kind } from "../../../kernel/core-ts/terminals/kernel/kinds.ts"
import {
  Cc,
  CC_BYTE,
  defaultTermios,
  Iflag,
  Ioctl,
  Lflag,
  Oflag,
  TermiosWord,
} from "../../../kernel/core-ts/terminals/kernel/termios.ts"
import { Master, Y } from "../../../kernel/core-ts/terminals/kernel/tty.ts"
import { RustCore } from "../../../kernel/core/core.ts"
import { PageCore } from "../../../kernel/core/page.ts"
import { type PageSide, TerminalsInRust } from "../../../kernel/core/terminals-in-rust.ts"
import { Disposition, F, type Kernel, MAX_TERMINALS, P, ProcState, T } from "../core.ts"
import {
  BUFFER,
  type Choose,
  type Dice,
  GUEST_PAGES,
  IOVS,
  OUT,
  PAGE,
  PROCESSES_AND_PIPES,
  Repairs,
  type Side,
  type Step,
  type Subject,
} from "./together.ts"
import { terminalsOf } from "./with-terminals.ts"

const SETTINGS = 3072
const READ_WRITE = 3 << FILE_ACCESS
/** What people type and programs print, as bytes. */
const TEXTS = [
  "a",
  "word ",
  "two words",
  "\r",
  "\r",
  "\n",
  "\t",
  "\x7f",
  "\x7f\x7f\x7f",
  "\x15",
  "\x17",
  "\x12",
  "\x16",
  "\x04",
  "\x11",
  "\x13",
  "\x01",
  "\x03",
  "\x1c",
  "\x1a",
  "\xc3\xa9",
  "\xe6\xbc\xa2",
  "\xff",
  "\0",
  ";",
  "x".repeat(300),
  "y".repeat(4100),
] as const
/** No longer than the stage. What is longer the two cores move in other pieces. */
const LENGTHS = [1, 2, 10, 100, 1000, 4096, 5000, 8192] as const
const INPUT_BITS = [
  Iflag.ISTRIP,
  Iflag.INLCR,
  Iflag.IGNCR,
  Iflag.ICRNL,
  Iflag.IXON,
  Iflag.IXON,
  Iflag.IXANY,
  Iflag.IMAXBEL,
  Iflag.IUTF8,
] as const
const OUTPUT_BITS = [Oflag.OPOST, Oflag.ONLCR, Oflag.OCRNL, Oflag.ONOCR, Oflag.ONLRET] as const
const LOCAL_BITS = [
  Lflag.ISIG,
  Lflag.ICANON,
  Lflag.ICANON,
  Lflag.ECHO,
  Lflag.ECHOE,
  Lflag.ECHOK,
  Lflag.ECHONL,
  Lflag.NOFLSH,
  Lflag.TOSTOP,
  Lflag.ECHOCTL,
  Lflag.IEXTEN,
] as const
/** Those of terminals, which end or stop a program that does nothing about them. */
const SIGNALS = [
  Signal.HUP,
  Signal.INT,
  Signal.QUIT,
  Signal.TSTP,
  Signal.TTIN,
  Signal.TTOU,
  Signal.WINCH,
] as const
/** Requests that take a number, or a place for the answer. */
const ASKED = [
  Ioctl.TCGETS,
  Ioctl.TIOCGPGRP,
  Ioctl.TIOCGSID,
  Ioctl.TIOCGWINSZ,
  Ioctl.FIONREAD,
  Ioctl.TIOCGPTN,
  Ioctl.TIOCGPTLCK,
] as const

const some = (dice: Dice, bits: readonly number[]): number =>
  bits.reduce((all, bit) => (dice.rarely(4) ? all ^ bit : all), 0)
/**
 * The settings of a new terminal with a few changes. No time limits: the two cores would look at the clock one after the other. And no
 * least count above one: a `read` that has some of its bytes keeps them in Rust, as on Linux, and TypeScript leaves them to others.
 */
function settingsFrom(dice: Dice): Uint8Array {
  const words = defaultTermios()
  words[TermiosWord.IFLAG]! ^= some(dice, INPUT_BITS)
  words[TermiosWord.OFLAG]! ^= some(dice, OUTPUT_BITS)
  words[TermiosWord.LFLAG]! ^= some(dice, LOCAL_BITS)
  const bytes = new Uint8Array(words.buffer)
  if (dice.rarely(4)) bytes[CC_BYTE + Cc.MIN] = dice.of([0, 1])
  if (dice.rarely(6)) bytes[CC_BYTE + Cc.EOL] = 0x3b
  if (dice.rarely(12)) bytes[CC_BYTE + dice.of([Cc.INTR, Cc.ERASE, Cc.STOP, Cc.EOF])] = 0
  return bytes
}
/** The keys that send a signal to the programs in front. */
const SIGNAL_KEYS: ReadonlyMap<number, Signal> = new Map([
  [0x03, Signal.INT],
  [0x1c, Signal.QUIT],
  [0x1a, Signal.TSTP],
])
/**
 * In Rust, as on Linux, a signal waits while its program is stopped, and in TypeScript it doesn't. So nobody types a key for one that
 * is stopped, or that a key before it may stop.
 */
function withoutRepaired(side: Side, slot: number, text: Uint8Array): Uint8Array {
  const { kernel } = side.runners.get(slot)!.worker
  const repairs = new Repairs(side)
  const inFront = Array.from({ length: MAX_TERMINALS }, (_, terminal) =>
    terminalsOf(kernel).get(terminal, T.Foreground),
  ).filter((group) => group > 0)
  const stop = text.findIndex((byte) => SIGNAL_KEYS.get(byte) === Signal.TSTP)
  return text.filter((byte, i) => {
    const signal = SIGNAL_KEYS.get(byte)
    if (signal === undefined) return true
    const isBehindStop = stop >= 0 && i > stop
    return !isBehindStop && !inFront.some((group) => repairs.isAtKill(P.Group, group, signal))
  })
}
function textFrom(dice: Dice, side: Side, slot: number): Uint8Array {
  const parts = Array.from({ length: 1 + dice.below(6) }, () => dice.of(TEXTS))
  const text = Uint8Array.from(parts.join(""), (letter) => letter.charCodeAt(0))
  return withoutRepaired(side, slot, text.subarray(0, 8192))
}
const told = (bytes: Uint8Array): string =>
  JSON.stringify(String.fromCharCode(...bytes.subarray(0, 60))) + ` (${bytes.length})`

/** What the page has in Rust, in a kernel that has its core in Rust. */
interface InRust {
  readonly core: RustCore
  readonly terminals: PageSide
}
const known = new WeakMap<Kernel, InRust>()
function inRust(kernel: Kernel): InRust | undefined {
  const { core } = kernel
  if (!(core instanceof RustCore)) return undefined
  const seen = known.get(kernel)
  if (seen) return seen
  const fail = (error: unknown): never => {
    throw error
  }
  const page = new PageCore(kernel, core.modules, fail, () => core)
  const made = { core, terminals: new TerminalsInRust(page, terminalsOf(kernel)) }
  known.set(kernel, made)
  return made
}
const pageSide = (kernel: Kernel): PageSide => inRust(kernel)?.terminals ?? terminalsOf(kernel)
/** Two changes, as the page makes them: a terminal, and then a descriptor for the side that programs have. */
function makeForPage(kernel: Kernel, slot: number): number {
  const rust = inRust(kernel)?.core
  const terminals = terminalsOf(kernel)
  const made = rust
    ? rust.makeTerminal(24, 80, 0)
    : kernel.update(() => terminals.createForPage(24, 80, 0, false))
  if (made < 0) return made
  return rust
    ? rust.openSide(slot, made, 0)
    : kernel.update(() => terminals.open(slot, made, READ_WRITE, 0, true))
}

/** The terminals of the page. */
function pageStep(dice: Dice, from: Side, slot: number): Step {
  const through = (text: string, act: (side: Side) => number): Step => ({ text, run: act })
  const kernelOf = (side: Side) => side.runners.get(slot)!.worker.kernel
  const pick = dice.below(1000)
  /** One of those that the page has. */
  const onOne = (side: Side, act: (terminal: number) => number): number => {
    const terminals = terminalsOf(kernelOf(side))
    const all = Array.from({ length: MAX_TERMINALS }, (_, terminal) => terminal).filter(
      (terminal) => terminals.isOpen(terminal) && terminals.get(terminal, Y.Master) === Master.PAGE,
    )
    return all.length === 0 ? 0 : act(all[pick % all.length]!)
  }
  switch (dice.below(8)) {
    case 0:
      return through("the page makes a terminal", (side) => {
        const { task } = side.runners.get(slot)!
        return makeForPage(kernelOf(side), task.home)
      })
    case 1:
      return through("the page asks for a size", (side) =>
        onOne(side, (terminal) => {
          pageSide(kernelOf(side)).askSize(terminal, 20 + (pick % 5), 80)
          return 0
        }),
      )
    case 2:
      return through("the page asks for the end", (side) =>
        onOne(side, (terminal) => {
          pageSide(kernelOf(side)).askEnd(terminal)
          return 0
        }),
      )
    case 3:
    case 4: {
      const most = dice.of([1, 100, 5000, 32_768])
      return through(`the page looks at ${most}`, (side) =>
        onOne(side, (terminal) => {
          const into = new Uint8Array(most)
          const count = pageSide(kernelOf(side)).look(terminal, into)
          return into
            .subarray(0, count)
            .reduce((sum, byte) => (Math.imul(sum, 31) + byte) >>> 0, count)
        }),
      )
    }
    default: {
      const text = textFrom(dice, from, slot)
      return through(`the page types ${told(text)}`, (side) =>
        onOne(side, (terminal) => pageSide(kernelOf(side)).type(terminal, text)),
      )
    }
  }
}

const stepOf: Choose = (dice, side, slot, index) => {
  if (dice.rarely(3)) return PROCESSES_AND_PIPES.choose(dice, side, slot, index)
  if (dice.rarely(6)) return pageStep(dice, side, slot)
  const [masters, slaves] = [side.filesOf(slot, Kind.MASTER), side.filesOf(slot, Kind.TERMINAL)]
  const call = (
    name: "ioctl" | "openMaster" | "openPeer" | "read" | "write",
    args: readonly number[],
    said: string,
    put: (bytes: Uint8Array, view: DataView) => void = () => {},
  ): Step => ({
    text: `${name}(${said})`,
    run: (at) => {
      const { buffer } = at.runners.get(slot)!.place.memory!
      put(new Uint8Array(buffer), new DataView(buffer))
      return at.call(slot, name, args)
    },
  })
  const openMaster = (): Step => {
    const flags = dice.of([0, 0, 1, 2, 4])
    return call("openMaster", [flags, dice.rarely(40) ? GUEST_PAGES * PAGE - 2 : OUT], `${flags}`)
  }
  const ask = (fd: number, request: Ioctl, arg: number): Step =>
    call("ioctl", [fd, request, arg], `${fd}, ${Ioctl[request]}, ${arg}`)
  const tell = (fd: number, request: Ioctl, bytes: Uint8Array): Step =>
    call(
      "ioctl",
      [fd, request, SETTINGS],
      `${fd}, ${Ioctl[request]}, ${bytes.join(" ")}`,
      (memory) => memory.set(bytes, SETTINGS),
    )
  const wordOf = (value: number): Uint8Array => new Uint8Array(Int32Array.of(value).buffer)
  const all = masters.concat(slaves)
  if (all.length === 0) return openMaster()
  const fd = dice.of(all)
  const { task, worker } = side.runners.get(slot)!
  const { kernel } = worker
  const anyPid = (): number => dice.of(Array.from(side.runners.values())).task.pid
  switch (dice.below(30)) {
    case 0:
      return openMaster()
    case 1:
    case 2:
    case 3: {
      const master = masters.length > 0 && !dice.rarely(20) ? dice.of(masters) : fd
      const file = kernel.file(slot, master)
      const terminal = kernel.fileWord(file, F.Target)
      const isLocked = terminalsOf(kernel).get(terminal, Y.Locked) !== 0
      if (isLocked && !dice.rarely(10)) return tell(master, Ioctl.TIOCSPTLCK, wordOf(0))
      const flags = dice.of([0, 0, 0, 1, 2, 4])
      if (dice.rarely(3)) return ask(master, Ioctl.TIOCGPTPEER, flags)
      const out = dice.rarely(40) ? GUEST_PAGES * PAGE - 2 : OUT
      return call("openPeer", [master, flags, out], `${master}, ${flags}`)
    }
    case 4:
      return {
        text: "setsid",
        run: (at) => at.runners.get(slot)!.worker.kernel.setsid(at.runners.get(slot)!.task.slot),
      }
    case 5:
    case 6:
    case 7:
    case 8:
    case 9:
    case 10:
    case 11:
    case 12: {
      const text = textFrom(dice, side, slot)
      return call("write", [fd, IOVS, 1, OUT], `${fd}, ${told(text)}`, (bytes, view) => {
        bytes.set(text, BUFFER)
        view.setUint32(IOVS, BUFFER, true)
        view.setUint32(IOVS + 4, text.length, true)
      })
    }
    case 13:
    case 14:
    case 15:
    case 16:
    case 17:
    case 18: {
      const length = dice.of(LENGTHS)
      return call("read", [fd, IOVS, 1, OUT], `${fd}, ${length}`, (_, view) => {
        view.setUint32(IOVS, BUFFER, true)
        view.setUint32(IOVS + 4, length, true)
      })
    }
    case 19:
    case 20:
    case 21: {
      const request = dice.of([Ioctl.TCSETS, Ioctl.TCSETS, Ioctl.TCSETSW, Ioctl.TCSETSF])
      return tell(fd, request, settingsFrom(dice))
    }
    case 22: {
      const size = new Uint8Array(Uint16Array.of(20 + dice.below(3), 80, 0, dice.below(2)).buffer)
      return tell(fd, Ioctl.TIOCSWINSZ, size)
    }
    case 23:
      return ask(fd, Ioctl.TCFLSH, dice.below(4))
    case 24: {
      const group = dice.rarely(4) ? dice.of([-1, 0, 4000]) : anyPid()
      return tell(fd, Ioctl.TIOCSPGRP, wordOf(group))
    }
    case 25:
      return ask(fd, dice.of([Ioctl.TIOCSCTTY, Ioctl.TIOCSCTTY, Ioctl.TIOCNOTTY]), 0)
    case 26:
      return ask(fd, dice.of([Ioctl.TCSBRK, Ioctl.TCXONC, 0x5499 as Ioctl]), dice.below(5))
    case 27:
    case 28:
      return ask(fd, dice.of(ASKED), dice.rarely(40) ? GUEST_PAGES * PAGE - 2 : OUT)
    default: {
      const signal = dice.of(SIGNALS)
      const hears = side.habits.hasHandlers ? [Disposition.Handle] : []
      const how = dice.of(
        [Disposition.Ignore, Disposition.Ignore, Disposition.Default].concat(hears),
      )
      return {
        text: `dispose ${signal} ${how}`,
        run: (at) =>
          at.runners.get(slot)!.worker.kernel.dispose(task.slot, signal, how, false, false),
      }
    }
  }
}
const ENDED: ReadonlySet<number> = new Set([ProcState.Zombie, ProcState.Free])
/**
 * The end of a session's leader sends SIGHUP to the group in the foreground. Of somebody there who is stopped, that is the end in
 * TypeScript. In Rust and on Linux it waits until they go on, for which `terminal-waits.ts` has a case.
 */
function watchLeaders(side: Side): () => boolean {
  const { kernel } = side.workers[0]!
  const terminals = terminalsOf(kernel)
  const homes = Array.from(side.runners.keys()).filter((slot) => kernel.homeOf(slot) === slot)
  const isHeld = (slot: number): boolean =>
    kernel.isStopped(slot) &&
    ((kernel.proc(slot, P.Caught) | kernel.proc(slot, P.Ignored)) & (1 << Signal.HUP)) === 0
  const held = new Set(homes.filter(isHeld).map((slot) => kernel.proc(slot, P.Group)))
  const leaders = homes.filter((slot) => {
    const terminal = kernel.proc(slot, P.Terminal) - 1
    const leads = kernel.proc(slot, P.Session) === kernel.proc(slot, P.Pid)
    return leads && terminal >= 0 && held.has(terminals.get(terminal, T.Foreground))
  })
  const pids = leaders.map((slot) => kernel.proc(slot, P.Pid))
  const hasEnded = (slot: number, i: number): boolean =>
    kernel.proc(slot, P.Pid) !== pids[i] || ENDED.has(kernel.proc(slot, P.State))
  return () => leaders.some(hasEnded)
}
export const TERMINALS: Subject = {
  habitsOf: (seed) => ({ ...PROCESSES_AND_PIPES.habitsOf(seed), watches: false }),
  choose: stepOf,
  watch: watchLeaders,
}
