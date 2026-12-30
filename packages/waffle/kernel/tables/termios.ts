/** `struct termios` as musl has it, and the numbers of Linux's terminal calls. */
export enum Cc {
  INTR = 0,
  QUIT = 1,
  ERASE = 2,
  KILL = 3,
  EOF = 4,
  TIME = 5,
  MIN = 6,
  START = 8,
  STOP = 9,
  SUSP = 10,
  EOL = 11,
  REPRINT = 12,
  DISCARD = 13,
  WERASE = 14,
  LNEXT = 15,
}
export enum Iflag {
  ISTRIP = 0o40,
  INLCR = 0o100,
  IGNCR = 0o200,
  ICRNL = 0o400,
  IXON = 0o2000,
  IXANY = 0o4000,
  IMAXBEL = 0o20000,
  IUTF8 = 0o40000,
}
export enum Oflag {
  OPOST = 0o1,
  ONLCR = 0o4,
  OCRNL = 0o10,
  ONOCR = 0o20,
  ONLRET = 0o40,
}
export enum Cflag {
  B38400 = 0o17,
  CS8 = 0o60,
  CREAD = 0o200,
}
export enum Lflag {
  ISIG = 0o1,
  ICANON = 0o2,
  ECHO = 0o10,
  ECHOE = 0o20,
  ECHOK = 0o40,
  ECHONL = 0o100,
  NOFLSH = 0o200,
  TOSTOP = 0o400,
  ECHOCTL = 0o1000,
  ECHOKE = 0o4000,
  IEXTEN = 0o100000,
}
/** Words of `struct termios`. The control characters follow the byte `c_line`. */
export enum TermiosWord {
  IFLAG = 0,
  OFLAG = 1,
  CFLAG = 2,
  LFLAG = 3,
  LINE = 4,
  ISPEED = 13,
  OSPEED = 14,
  WORDS = 15,
}
export const CC_BYTE = 17
/** A key set to this value is off. */
export const DISABLED = 0

export enum Ioctl {
  TCGETS = 0x5401,
  TCSETS = 0x5402,
  TCSETSW = 0x5403,
  TCSETSF = 0x5404,
  TCSBRK = 0x5409,
  TCXONC = 0x540a,
  TCFLSH = 0x540b,
  TIOCSCTTY = 0x540e,
  TIOCGPGRP = 0x540f,
  TIOCSPGRP = 0x5410,
  TIOCGWINSZ = 0x5413,
  TIOCSWINSZ = 0x5414,
  FIONREAD = 0x541b,
  TIOCNOTTY = 0x5422,
  TIOCGSID = 0x5429,
  TIOCGPTN = 0x80045430,
  TIOCSPTLCK = 0x40045431,
  TIOCGPTLCK = 0x80045439,
  TIOCGPTPEER = 0x5441,
}
/** What `tcflush` throws away. */
export enum Flush {
  INPUT = 0,
  OUTPUT = 1,
  BOTH = 2,
}
/** What `tcflow` does: it stops and starts the output here, or sends the key for that to the other side. */
export enum FlowCall {
  STOP = 0,
  START = 1,
  SEND_STOP = 2,
  SEND_START = 3,
}

const DEFAULT_KEYS: readonly (readonly [Cc, number])[] = [
  [Cc.INTR, 0x03],
  [Cc.QUIT, 0x1c],
  [Cc.ERASE, 0x7f],
  [Cc.KILL, 0x15],
  [Cc.EOF, 0x04],
  [Cc.MIN, 1],
  [Cc.START, 0x11],
  [Cc.STOP, 0x13],
  [Cc.SUSP, 0x1a],
  [Cc.REPRINT, 0x12],
  [Cc.DISCARD, 0x0f],
  [Cc.WERASE, 0x17],
  [Cc.LNEXT, 0x16],
]
const DEFAULT_SPEED = 38400

/** The settings of a new terminal. */
export function defaultTermios(): Int32Array {
  const words = new Int32Array(TermiosWord.WORDS)
  words[TermiosWord.IFLAG] = Iflag.ICRNL | Iflag.IMAXBEL | Iflag.IUTF8
  words[TermiosWord.OFLAG] = Oflag.OPOST | Oflag.ONLCR
  words[TermiosWord.CFLAG] = Cflag.B38400 | Cflag.CS8 | Cflag.CREAD
  words[TermiosWord.LFLAG] =
    Lflag.ISIG |
    Lflag.ICANON |
    Lflag.ECHO |
    Lflag.ECHOE |
    Lflag.ECHOK |
    Lflag.ECHOCTL |
    Lflag.ECHOKE |
    Lflag.IEXTEN
  words[TermiosWord.ISPEED] = words[TermiosWord.OSPEED] = DEFAULT_SPEED
  const bytes = new Uint8Array(words.buffer)
  for (const [key, value] of DEFAULT_KEYS) bytes[CC_BYTE + key] = value
  return words
}
/** Flags of `tty_openpt` and `tty_open_peer`. With neither of the last two a side is open to read and to write. */
export enum PtyFlag {
  CLOEXEC = 1,
  NONBLOCK = 2,
  NOCTTY = 4,
  RDONLY = 8,
  WRONLY = 16,
}
