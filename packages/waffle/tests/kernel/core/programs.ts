/** The calls of a program, for the small kernels of `../world.ts`, which have none. */
import type { Calls } from "../../../kernel/abi/calls.ts"
import { parkPlacement } from "../../../kernel/abi/placement.ts"
import { WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import { App, APP_BASE } from "../../../kernel/core-ts/terminals/kernel/rows.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { makePlace, type Place } from "../../../kernel/worker/program.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { P, type Task } from "../core.ts"
import { AT_CWD, type World } from "../world.ts"
import { type Asked, putQuestions } from "./polling.ts"

const GUEST_PAGES = 2
const [IOVS, OUT, QUESTIONS, ANSWERS, BUFFER] = [0, 256, 1024, 2048, 4096] as const
/** Where the texts of a call are. */
const TEXTS = [65536, 65536 + 8192] as const
const WASI = "wasi_snapshot_preview1"
const PROC = "runtime_proc"
const WANTED = [
  [WASI, "fd_read"],
  [WASI, "fd_write"],
  [WASI, "path_create_directory"],
  [WASI, "path_link"],
  [WASI, "path_remove_directory"],
  [WASI, "path_rename"],
  [WASI, "path_symlink"],
  [WASI, "path_unlink_file"],
  [PROC, "pipe2"],
  [PROC, "waitid"],
  [WASI, "poll_oneoff"],
  [PROC, "tty_openpt"],
  [PROC, "tty_open_peer"],
  [PROC, "tty_ioctl"],
  // A program that can have threads keeps the files of its calls.
  ["wasi", "thread-spawn"],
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
/** Writes `length` bytes that are not zero. */
export function fill(h: Hand, fd: number, length: number): number {
  const {
    guest: { bytes },
  } = placeOf(h.world)
  for (let i = 0; i < length; i++) bytes[BUFFER + i] = 1 + (i % 251)
  return write(h, fd, length)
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
// ---- Names ----

/** Puts a text into the memory of the program, and answers what a call says of it. */
function text(h: Hand, place: 0 | 1, value: string): [at: number, bytes: number] {
  const { written } = new TextEncoder().encodeInto(
    value,
    placeOf(h.world).guest.bytes.subarray(TEXTS[place]),
  )
  return [TEXTS[place], written]
}
const withPath =
  (name: "path_create_directory" | "path_remove_directory" | "path_unlink_file") =>
  (h: Hand, path: string): number =>
    made(h, WASI, name, AT_CWD, ...text(h, 0, path))
export const mkdir = withPath("path_create_directory")
export const rmdir = withPath("path_remove_directory")
export const unlink = withPath("path_unlink_file")
export const symlink = (h: Hand, target: string, path: string): number =>
  made(h, WASI, "path_symlink", ...text(h, 1, target), AT_CWD, ...text(h, 0, path))
export const link = (h: Hand, from: string, to: string): number =>
  made(h, WASI, "path_link", AT_CWD, 0, ...text(h, 0, from), AT_CWD, ...text(h, 1, to))
export const rename = (h: Hand, from: string, to: string): number =>
  made(h, WASI, "path_rename", AT_CWD, ...text(h, 0, from), AT_CWD, ...text(h, 1, to))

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
