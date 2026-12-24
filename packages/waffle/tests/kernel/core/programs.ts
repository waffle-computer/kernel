/** The calls of a program, for the small kernels of `../world.ts`, which have none. */
import type { Calls } from "../../../kernel/abi/calls.ts"
import { parkPlacement } from "../../../kernel/abi/placement.ts"
import { TypeFlag } from "../../../kernel/abi/socket-wire.ts"
import { WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import { App, APP_BASE } from "../../../kernel/core-ts/terminals/kernel/rows.ts"
import { Domain, SocketType } from "../../../kernel/core-ts/terminals/kernel/sockets.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { makePlace, type Place } from "../../../kernel/worker/program.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { P, type Task } from "../core.ts"
import type { World } from "../world.ts"
import { type Asked, putQuestions } from "./polling.ts"
import { putAddress, SOCKET_IMPORTS, type SocketName } from "./socket-steps.ts"
import "./sockets.ts"

const GUEST_PAGES = 3
const [IOVS, OUT, QUESTIONS, ANSWERS, BUFFER] = [0, 256, 1024, 2048, 4096] as const
const WASI = "wasi_snapshot_preview1"
const PROC = "runtime_proc"
const WANTED = [
  [WASI, "fd_read"],
  [WASI, "fd_write"],
  [PROC, "pipe2"],
  [PROC, "waitid"],
  [WASI, "poll_oneoff"],
  [WASI, "fd_close"],
  // A program that can have threads keeps the files of its calls.
  ["wasi", "thread-spawn"],
  ...Object.values(SOCKET_IMPORTS).map(([module, name]) => [module, name] as const),
] as const

/** The process `task` is the only one left of app number `app`, which the process `owner` has started. */
export function joinApp(
  { task: caller, world: { kernel, words } }: Hand,
  { task = caller, app = task.pid, owner = 0 }: { task?: Task; app?: number; owner?: number } = {},
): void {
  words[APP_BASE + App.First] = app
  words[APP_BASE + App.Owner] = owner
  words[APP_BASE + App.Left] = 1
  kernel.setProc(task.slot, P.App, 1)
}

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
export const close = (h: Hand, fd: number): number => made(h, WASI, "fd_close", fd)
/** The two descriptors are the first that are free. With `quick` they close with `exec`, and no call waits for them. */
export function socketPair(h: Hand, quick = false): number {
  const ways = quick ? TypeFlag.CLOEXEC | TypeFlag.NONBLOCK : 0
  return net(h, "socketpair", Domain.UNIX, SocketType.STREAM | ways, 0, OUT)
}
/** A call of `runtime_net`, with `address` where `socket-steps.ts` puts one. */
export function net(h: Hand, name: SocketName, ...args: number[]): number {
  return made(h, SOCKET_IMPORTS[name][0], name, ...args)
}
export function netWith(
  h: Hand,
  name: SocketName,
  fd: number,
  address: Uint8Array,
  ...before: number[]
): number {
  const there = putAddress(placeOf(h.world).memory!, address)
  return net(h, name, fd, ...before, ...there, ...(before.length > 0 ? [OUT] : []))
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
