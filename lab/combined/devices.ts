/** The devices, and the names that stand for an open file. */
export enum Device {
  NULL = 0x103,
  ZERO = 0x105,
  FULL = 0x107,
  RANDOM = 0x108,
  URANDOM = 0x109,
  TTY = 0x500,
}
const DEVICE_NAMES: Readonly<Record<number, string>> = { [Device.NULL]: "/dev/null", [Device.ZERO]: "/dev/zero", [Device.RANDOM]: "/dev/random", [Device.URANDOM]: "/dev/urandom", [Device.TTY]: "/dev/tty" }
export const deviceName = (rdev: number): string | undefined => DEVICE_NAMES[rdev]

/** What `st_dev` says. Numbers of files and of pipes have nothing to do with each other, and programs compare them. */
export enum FileSystem {
  PIPES = 1,
  TERMINALS = 2,
  /** Sockets and whatever else has no file. */
  OTHERS = 3,
  /** The first volume of the store. The other volumes follow it. */
  FILES = 4,
}

const RANDOM_CHUNK = 65536

export function readDevice(rdev: number, into: Uint8Array): number {
  if (rdev === Device.NULL) return 0
  if (rdev !== Device.RANDOM && rdev !== Device.URANDOM) {
    into.fill(0)
    return into.length
  }
  for (let at = 0; at < into.length; at += RANDOM_CHUNK) {
    const chunk = new Uint8Array(Math.min(RANDOM_CHUNK, into.length - at))
    into.set(crypto.getRandomValues(chunk), at)
  }
  return into.length
}

export const NO_NAME = -1
const STDIO: Readonly<Record<string, number>> = { stdin: 0, stdout: 1, stderr: 2 }
/** The descriptor that a name such as `/dev/fd/3` or `/dev/stdin` stands for, or `NO_NAME`. */
export function openName(path: string): number {
  if (!path.startsWith("/dev/") && !path.startsWith("/proc/self/fd/")) return NO_NAME
  const [, number, name] = /^(?:\/(?:dev|proc\/self)\/fd\/(\d{1,4})|\/dev\/(std(?:in|out|err)))$/.exec(path) ?? []
  if (number !== undefined) return Number(number)
  return name === undefined ? NO_NAME : STDIO[name]!
}
