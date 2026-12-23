import {
  DataViewConstructor,
  dataViewGetUint32,
  dataViewSetUint32,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteLength,
  typedArrayByteOffset,
  Uint8ArrayConstructor,
} from "../intrinsics.ts"
export const TTY_MASTER_INGRESS_CAP = 65_536
export const TTY_READABLE_CAP = 65_536
export const TTY_OUTPUT_CAP = 65_536
export const TTY_MAX_CANON_LINE = 4_096
export const TTY_MAX_CANON_RECORDS = 4_096

/** Musl `struct termios` wire size (4×u32 flags + u8 c_line + 32B c_cc + 3B pad + 2×u32 speeds). */
export const TERMIOS_BYTES = 60

/** The two ends of a pseudo-terminal pair. */
export const TtyRole = objectFreeze({ MASTER: "master", SLAVE: "slave" })
export type TtyRole = (typeof TtyRole)[keyof typeof TtyRole]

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
