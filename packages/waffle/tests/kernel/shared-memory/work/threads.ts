/** Three threads that map the same file: two of one program, and one of another program. */
import { expect } from "bun:test"
import type { Steps } from "../../../../kernel/shared-memory/work/contract.ts"
import { PAGE } from "../../core/mapping-fixture.ts"
import { type Program, ROOM, type System, until } from "./system.ts"
import { type Turns, turnsOf } from "./turns.ts"

export const BASE = 2 * PAGE
export const TWIN = 9 * PAGE
export const FIRST = { copy: BASE, twin: TWIN, capacity: PAGE }
/** Where a sibling works. The first page has the room of the other thread. */
const SIBLING_ROOM = PAGE

export interface Thread {
  readonly program: Program
  readonly turns: Turns
}
export interface Threads {
  readonly a: Thread
  /** Another thread of the same program, on the second Worker. */
  readonly sibling: Thread
  /** Another program with the same file. */
  readonly peer: Thread
}
function begun(program: Program, room: number): Thread {
  const turns = turnsOf(program, room)
  program.before = () => turns.before()
  program.hooks.fill = (map, file) => turns.fill(map, file)
  run(turns.start())
  return { program, turns }
}
export function threadsOf(system: System, world = system.world): Threads {
  const a = system.program(world)
  return {
    a: begun(a, ROOM),
    sibling: begun(system.thread(a), SIBLING_ROOM),
    peer: begun(system.program(system.other), ROOM),
  }
}

/** Runs what may not wait for anybody. */
export function run(steps: Steps<void>): void {
  const { done, value } = steps.next()
  if (!done) throw new Error(`It has to wait for ${JSON.stringify(value)}`)
}
/** A call that nobody else has to do anything for. */
export function call({ turns }: Pick<Thread, "turns">): void {
  run(turns.before())
  run(turns.after())
}
/** Comes back when the call sleeps. */
export async function asleep(
  program: Program,
  ask: () => Promise<number>,
): Promise<{ readonly asked: Promise<number> }> {
  const { sleeps } = program
  const asked = ask()
  asked.catch(() => {})
  await until(() => program.sleeps > sleeps)
  return { asked }
}
/** Maps the first page of the file for the program and for its peer. */
export async function mapped({ a, peer }: Threads, path: string): Promise<number> {
  const fd = a.program.open(path)
  expect(await a.program.request({ ...FIRST, fd })).toBe(0)
  expect(await peer.program.request({ ...FIRST, fd: peer.program.open(path) })).toBe(0)
  return fd
}
