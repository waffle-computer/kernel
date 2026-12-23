/**
 * Somebody else changes a file, or reads on in it, at every step of a read. The bytes must come from one state of the file,
 * and of two processes with one position no two may get the same bytes. In a process: `LAB_CORE=rust-checked bun
 * lab/core-rust/hard-tests.ts between`. It takes the build that pauses before loads too. The TypeScript has no such pauses.
 */
import { Open } from "../abi/wire.ts"
import { Hand } from "../combined/core/cases.ts"
import type { PartResult } from "../combined/core/parts.ts"
import { copyOf, newWorker, OTHER, restore, tablesOf, WORKER } from "../combined/core/world.ts"
import { P } from "../combined/kernel/layout.ts"
import { Task } from "../combined/task.ts"
import { Head } from "../files/src/shared/layout.ts"
import { bytesOf, read } from "./programs.ts"

const PATH = "/open/read"
const [OWN, SPARE] = [0, 1] as const
const LENGTH = 10_000
const WANTED = 5000
const SHORT = 100
const THEIRS = 3000
const MOST_STEPS = 100_000
/** Each word says where it is, and `kind` whose it is. */
function text(kind: number, length = LENGTH): Uint8Array {
  return new Uint8Array(Uint32Array.from({ length: Math.ceil(length / 4) }, (_, i) => i << 8 | kind).buffer, 0, length)
}
enum Kind { Old = 1, New = 2, Foreign = 3 }
const has = (got: Uint8Array, want: Uint8Array): boolean => got.length === want.length && got.every((byte, i) => byte === want[i])

/** What the other one does, and what the reader may have got then. */
interface Act {
  prepare?(h: Hand): Task
  act(other: Hand, child: Task | undefined): Uint8Array | undefined
  right(got: Uint8Array, theirs: Uint8Array | undefined): boolean
}
function fill(h: Hand, path: string, content: Uint8Array): void {
  const fd = h.open(path, { flags: Open.CREAT | Open.TRUNC, write: true })
  const written = fd < 0 ? fd : h.world.calls.write(h.task, fd, content)
  if (written !== content.length) throw new Error(`${path}: ${written}`)
  h.world.five.close(fd)
}
const acts: Readonly<Record<string, Act>> = {
  "write it anew": {
    act: (other) => void fill(other, PATH, text(Kind.New)),
    right: (got) => has(got, text(Kind.Old, WANTED)) || has(got, text(Kind.New, WANTED)),
  },
  "make it shorter, and give its pages to another file": {
    act: (other) => { fill(other, PATH, text(Kind.New, SHORT)); fill(other, "/open/foreign", text(Kind.Foreign)) },
    right: (got) => has(got, text(Kind.Old, WANTED)) || has(got, text(Kind.New, SHORT)),
  },
  "read on in it": {
    prepare: (h) => {
      const slot = h.world.kernel.fork(h.task.slot)
      return new Task(slot, h.world.kernel.proc(slot, P.Pid))
    },
    act: (other, child) => {
      const into = new Uint8Array(THEIRS)
      const count = other.world.calls.read(child!, OWN, into)
      return into.subarray(0, count)
    },
    right: (got, theirs) => {
      const whole = text(Kind.Old)
      if (!theirs) return has(got, whole.subarray(0, WANTED))
      const isFirst = has(got, whole.subarray(0, WANTED)) && has(theirs, whole.subarray(WANTED, WANTED + THEIRS))
      return isFirst || has(theirs, whole.subarray(0, THEIRS)) && has(got, whole.subarray(THEIRS, THEIRS + WANTED))
    },
  },
}

/** Answers at how many steps the other one could do it. While somebody has the lock, it would wait. */
function tryAct(name: string, { prepare, act, right }: Act, bad: string[]): string {
  const hand = new Hand(false)
  const { kernel: { memory, words }, at, tasks } = hand.world
  fill(hand, PATH, text(Kind.Old))
  hand.chmod(PATH, 0o666)
  if (hand.open(PATH) !== OWN) throw new Error("not the first descriptor")
  const child = prepare?.(hand)
  const live = tablesOf(hand.world)
  const before = copyOf(live)
  const lock = at.base + Head.LOCK
  let done = 0
  for (let step = 0; step < MOST_STEPS; step++) {
    restore(live, before)
    const other = new Hand(false).with(newWorker(memory, at, OTHER, tasks)).as(SPARE)
    let left = step
    const did: { theirs?: Uint8Array } = {}
    const world = newWorker(memory, at, WORKER, tasks, () => {
      if (left-- !== 0 || words[lock] !== 0) return
      done++
      did.theirs = act(other, child)
    })
    hand.with(world).as(OWN)
    const count = read(hand, OWN, WANTED)
    if (count !== 0) bad.push(`${name}, at step ${step}: errno ${count}`)
    else if (!right(bytesOf(hand), did.theirs)) bad.push(`${name}, at step ${step}: ${bytesOf(hand).length} bytes that were never there together`)
    if (left >= 0) return `${name}: ${step} steps, ${done} times in between`
  }
  throw new Error(`${name}: it never ends`)
}

export function between(): PartResult {
  const bad: string[] = []
  const said = Object.entries(acts).map(([name, act]) => tryAct(name, act, bad))
  return { text: said.join("\n"), bad }
}
