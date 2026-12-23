/** The devices, and what `stat` says of files that are in no volume. */
export enum Device {
  NULL = 0x103,
  ZERO = 0x105,
  FULL = 0x107,
  RANDOM = 0x108,
  URANDOM = 0x109,
  TTY = 0x500,
}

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
