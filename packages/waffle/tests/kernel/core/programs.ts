/** The calls of a program, for the small kernels of `../world.ts`, which have none. */
import type { Calls } from "../../../kernel/abi/calls.ts"
import { parkPlacement } from "../../../kernel/abi/placement.ts"
import { WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { makePlace, type Place } from "../../../kernel/worker/program.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Task } from "../core.ts"
import type { World } from "../world.ts"
import { type Asked, putQuestions } from "./polling.ts"

const GUEST_PAGES = 2
const [IOVS, OUT, QUESTIONS, ANSWERS, BUFFER] = [0, 256, 1024, 2048, 4096] as const
const WASI = "wasi_snapshot_preview1"
const PROC = "runtime_proc"
const WANTED = [
  [WASI, "fd_read"],
  [WASI, "fd_write"],
  [PROC, "pipe2"],
  [PROC, "waitid"],
  [WASI, "poll_oneoff"],
  [PROC, "tty_openpt"],
  [PROC, "tty_open_peer"],
  [PROC, "tty_ioctl"],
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
export function made(h: Hand, module: string, name: string, ...args: number[]): number {
  const place = placeOf(h.world)
  place.seat.proc = h.task
  place.beside?.enter(h.task.slot)
  return (place.imports[module]![name] as unknown as (...args: number[]) => number)(...args)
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
/** The word at an address of the program. With `value` it becomes that first. */
export function wordAt(h: Hand, address: number, value?: number): number {
  const { view } = placeOf(h.world).guest
  if (value !== undefined) view.setInt32(address, value, true)
  return view.getInt32(address, true)
}
/** Where the next `write` takes its first piece from. Answers its length. */
export function putText(h: Hand, text: string): number {
  const { bytes } = placeOf(h.world).guest
  return new TextEncoder().encodeInto(text, bytes.subarray(BUFFER)).written
}
/** What the last read brought, of one piece. */
export function bytesOf(h: Hand): Uint8Array {
  const {
    guest: { view },
  } = placeOf(h.world)
  return new Uint8Array(view.buffer, BUFFER, view.getUint32(OUT, true)).slice()
}
export const pipe = (h: Hand, flags = 0): number => made(h, PROC, "pipe2", OUT, flags)
export const read = (h: Hand, fd: number, ...lengths: number[]): number =>
  moves(h, "fd_read", fd, ...lengths)
export const write = (h: Hand, fd: number, ...lengths: number[]): number =>
  moves(h, "fd_write", fd, ...lengths)
export const wait = (h: Hand, events: number = WaitOption.EXITED, options = 0): number =>
  made(h, PROC, "waitid", WaitId.ALL, 0, events | options | WaitOption.NOHANG, OUT)
export function poll(h: Hand, ...asked: readonly Asked[]): number {
  putQuestions(placeOf(h.world).guest.view, QUESTIONS, asked)
  return made(h, WASI, "poll_oneoff", QUESTIONS, ANSWERS, asked.length, OUT)
}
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
