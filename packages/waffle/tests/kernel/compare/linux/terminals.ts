/** `ioctl` for terminals on real Linux. */
import { CC_BYTE, Iflag, Ioctl, PtyFlag, TermiosWord } from "../../../../kernel/tables/termios.ts"
import { type Call, NotOnLinux, NOWHERE } from "./call.ts"
import { O, Sys } from "./numbers.ts"
import { TERMINALS } from "./sandbox.ts"

const FIRST_IFLAG = Iflag.ICRNL | Iflag.IMAXBEL | Iflag.IUTF8

/** What `ioctl` does with its argument: how many bytes it reads and writes there, or that it is a number. */
const IOCTLS: Readonly<Record<number, readonly [reads: number, writes: number]>> = {
  [Ioctl.TIOCGPGRP]: [0, 4],
  [Ioctl.TIOCSPGRP]: [4, 0],
  [Ioctl.TIOCGWINSZ]: [0, 8],
  [Ioctl.TIOCSWINSZ]: [8, 0],
  [Ioctl.FIONREAD]: [0, 4],
  [Ioctl.TIOCGSID]: [0, 4],
  [Ioctl.TIOCGPTN]: [0, 4],
  [Ioctl.TIOCSPTLCK]: [4, 0],
  [Ioctl.TIOCGPTLCK]: [0, 4],
}
const GETS: readonly number[] = [Ioctl.TCGETS]
const SETS: readonly number[] = [Ioctl.TCSETS, Ioctl.TCSETSW, Ioctl.TCSETSF]
/** The kernel's `struct termios`, which has fewer keys and no speeds. */
const TERMIOS = {
  BYTES: 36,
  KEYS: 17,
  KEY_COUNT: 19,
  SPEED: 0o10017,
  B38400: 0o17,
  RATE: 38400,
} as const
function getSettings(call: Call, fd: number, out: number): number {
  const from = call.told(
    TERMIOS.BYTES,
    (at) => call.sys(Sys.IOCTL, fd, Ioctl.TCGETS, at),
    call.holds(out, TermiosWord.WORDS * 4),
  )
  const to = new Uint8Array(TermiosWord.WORDS * 4)
  to.set(from.subarray(0, TERMIOS.KEYS))
  to.set(from.subarray(TERMIOS.KEYS, TERMIOS.KEYS + TERMIOS.KEY_COUNT), CC_BYTE)
  const view = new DataView(to.buffer)
  const speed = view.getUint32(TermiosWord.CFLAG * 4, true) & TERMIOS.SPEED
  const rate = speed === TERMIOS.B38400 ? TERMIOS.RATE : 0
  for (const word of [TermiosWord.ISPEED, TermiosWord.OSPEED]) view.setUint32(word * 4, rate, true)
  call.write(out, to)
  return 0
}
function setSettings(call: Call, fd: number, request: number, from: number): number {
  const given = call.memory.slice(from, from + CC_BYTE + TERMIOS.KEY_COUNT)
  if (given.length < TERMIOS.BYTES) return call.sys(Sys.IOCTL, fd, request, NOWHERE)
  return call.sys(Sys.IOCTL, fd, request, call.give(given))
}
export function ioctl(call: Call, args: readonly number[]): number {
  const [fd, request, arg] = args as [number, number, number]
  if (GETS.includes(request)) return getSettings(call, fd, arg)
  if (SETS.includes(request)) return setSettings(call, fd, request, arg)
  if (request === Ioctl.TIOCGPTPEER) return call.sys(Sys.IOCTL, fd, request, ptyFlags(arg))
  const known = IOCTLS[request]
  if (!known) return call.sys(Sys.IOCTL, fd, request, arg)
  const [reads, writes] = known
  if (reads > 0) return call.sys(Sys.IOCTL, fd, request, call.bytes(arg, reads))
  call.result(arg, writes, (at) => call.sys(Sys.IOCTL, fd, request, at))
  return 0
}
/**
 * A new terminal is set as in Waffle, which begins as the terminals of a desktop do: it takes UTF-8, rings when a line is full, and
 * no key stops its output. On Linux whoever opens it for them has to set that. All other settings are the same.
 */
export function openMaster(call: Call, flags: number): number {
  const fd = call.sys(
    Sys.OPENAT,
    TERMINALS,
    call.give(new TextEncoder().encode("ptmx\0")),
    ptyFlags(flags),
  )
  const settings = call.told(TERMIOS.BYTES, (at) => call.sys(Sys.IOCTL, fd, Ioctl.TCGETS, at))
  new DataView(settings.buffer).setInt32(0, FIRST_IFLAG, true)
  call.sys(Sys.IOCTL, fd, Ioctl.TCSETS, call.give(settings))
  return fd
}
const KNOWN_FLAGS =
  PtyFlag.WRONLY | PtyFlag.RDONLY | PtyFlag.CLOEXEC | PtyFlag.NONBLOCK | PtyFlag.NOCTTY
export function ptyFlags(flags: number): number {
  const isBoth = (flags & PtyFlag.WRONLY) !== 0 && (flags & PtyFlag.RDONLY) !== 0
  if (isBoth || (flags & ~KNOWN_FLAGS) !== 0) throw new NotOnLinux("flags that only Waffle has")
  const access = flags & PtyFlag.WRONLY ? O.WRONLY : O.RDWR
  return (
    (flags & PtyFlag.RDONLY ? 0 : access) |
    (flags & PtyFlag.CLOEXEC ? O.CLOEXEC : 0) |
    (flags & PtyFlag.NONBLOCK ? O.NONBLOCK : 0) |
    (flags & PtyFlag.NOCTTY ? O.NOCTTY : 0)
  )
}
