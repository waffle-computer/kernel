/** The calls of a program, for the small kernels of `../world.ts`, which have none. */
import type { Calls } from "../../../kernel/abi/calls.ts"
import { parkPlacement } from "../../../kernel/abi/placement.ts"
import {
  RIGHT_READ,
  RIGHT_WRITE,
  type Signal,
  WaitId,
  WaitOption,
  Whence,
} from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import type { LockMode } from "../../../kernel/core-ts/terminals/kernel/locks.ts"
import { makePlace, type Place } from "../../../kernel/worker/program.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { FOLLOW, type Task } from "../core.ts"
import { AT_CWD, type World } from "../world.ts"
import type { Command } from "./added.ts"

const GUEST_PAGES = 2
const [IOVS, OUT, PATH, BUFFER] = [0, 256, 512, 4096] as const
const WASI = "wasi_snapshot_preview1"
const PROC = "runtime_proc"
const FS = "runtime_fs"
const WANTED = [
  [FS, "path_open_mode"],
  [FS, "fd_flock"],
  [FS, "fd_lock"],
  [WASI, "fd_read"],
  [WASI, "fd_write"],
  [PROC, "pipe2"],
  [PROC, "waitid"],
  // A program that can have threads keeps the files of its calls.
  ["wasi", "thread-spawn"],
] as const

/** What comes out of a call that would wait. */
class Waits extends Error {}

const places = new WeakMap<World, Place>()
function placeOf(world: World): Place {
  const known = places.get(world)
  if (known) return known
  const placement = parkPlacement(world.calls as Calls<Task>, () => {
    throw new Waits("nothing has to wait here")
  })
  const place = makePlace(
    {
      wanted: WANTED.map(([module, name]) => ({ module, name })),
      outside: { initial: GUEST_PAGES, maximum: GUEST_PAGES },
    },
    world.calls,
    placement,
    world.kernel.core as RustCore | undefined,
  )
  place.guest.bind(place.memory!)
  places.set(world, place)
  return place
}
export function made(
  h: Hand,
  module: string,
  name: string,
  ...args: readonly (number | bigint)[]
): number {
  const place = placeOf(h.world)
  place.seat.proc = h.task
  place.beside?.enter(h.task.slot)
  return (
    place.imports[module]![name] as unknown as (...args: readonly (number | bigint)[]) => number
  )(...args)
}
function moves(h: Hand, name: "fd_read" | "fd_write", fd: number, ...lengths: number[]): number {
  const {
    guest: { view },
  } = placeOf(h.world)
  lengths.forEach((length, i) => {
    view.setUint32(IOVS + i * 8, BUFFER, true)
    view.setUint32(IOVS + i * 8 + 4, length, true)
  })
  return made(h, WASI, name, fd, IOVS, lengths.length, OUT)
}
/** What the last read brought, of one piece. */
export function bytesOf(h: Hand): Uint8Array {
  const {
    guest: { view },
  } = placeOf(h.world)
  return new Uint8Array(view.buffer, BUFFER, view.getUint32(OUT, true)).slice()
}
/** What a program wants to do with a file, as `open` gets it. */
export enum Rights {
  READ = RIGHT_READ,
  WRITE = RIGHT_WRITE,
  BOTH = RIGHT_READ | RIGHT_WRITE,
}
/** The descriptor, or minus an errno. */
export function open(h: Hand, path: string, rights: Rights, fdFlags = 0): number {
  const {
    guest: { view, bytes },
  } = placeOf(h.world)
  const { written } = new TextEncoder().encodeInto(path, bytes.subarray(PATH))
  const how = [0, BigInt(rights), 0n, fdFlags, 0] as const
  const errno = made(h, FS, "path_open_mode", AT_CWD, FOLLOW, PATH, written, ...how, OUT)
  return errno === 0 ? view.getInt32(OUT, true) : -errno
}
export const flock = (h: Hand, fd: number, operation: number): number =>
  made(h, FS, "fd_flock", fd, operation)
/** A lock on the bytes from `start` on. With the length 0 it has no end. */
export function lock(
  h: Hand,
  fd: number,
  command: Command,
  mode: LockMode,
  [start, length]: readonly [start: number, length: number],
): number {
  const range = [BigInt(start), BigInt(length)] as const
  return made(h, FS, "fd_lock", fd, command, mode, Whence.SET, ...range, OUT)
}
/** From now on a handler of the program takes the signal, and the call that it runs in ends with that. */
export function handles(h: Hand, signal: Signal): void {
  const { kernel } = h.world
  placeOf(h.world).seat.dispatch = () => (kernel.claimSignal(h.task.slot) === signal ? 1 : 0)
}
export const pipe = (h: Hand, flags = 0): number => made(h, PROC, "pipe2", OUT, flags)
export const read = (h: Hand, fd: number, ...lengths: number[]): number =>
  moves(h, "fd_read", fd, ...lengths)
export const write = (h: Hand, fd: number, ...lengths: number[]): number =>
  moves(h, "fd_write", fd, ...lengths)
export const wait = (h: Hand, events: number = WaitOption.EXITED, options = 0): number =>
  made(h, PROC, "waitid", WaitId.ALL, 0, events | options | WaitOption.NOHANG, OUT)
/** Makes a call that has to wait, and leaves it there. */
export function waits(call: () => number): void {
  try {
    call()
  } catch (error) {
    if (error instanceof Waits) return
    throw error
  }
  throw new Error("it didn't have to wait")
}
