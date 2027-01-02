/**
 * The disk Worker is gone, and everybody has to look again. It takes whoever waits for it off the list before it wakes them, so one
 * that the list no longer has may be asleep as well.
 */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { G, MAX_WORKERS, P, W, WORKER_BASE } from "../../../kernel/tables/layout.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import type { World } from "../world.ts"
import { read, waits } from "./programs.ts"
import { awaitDisk } from "./stopped-disk.ts"

/** The first process waits for the disk, and is woken without what it needs. */
export function askDisk(h: Hand): void {
  awaitDisk(h)
  h.world.wakes.diskAnswered()
}
const placeOnList = (slot: number): readonly [word: number, bit: number] => [
  G.DiskWait + (slot >>> 5),
  1 << (slot % 32),
]
/** Whether this process or thread is on the list of those who wait for the disk. */
export function waitsForDisk({ words }: World, slot: number): boolean {
  const [word, bit] = placeOnList(slot)
  return (words[word]! & bit) !== 0
}
/** The word on which each process and each Worker sleeps. It changes when somebody wakes them. */
function wakeWords({ words, kernel, at }: World): ReadonlyMap<string, number> {
  const processes = Array.from({ length: at.processes }, (_, slot): [string, number] => [
    `process ${slot}`,
    kernel.proc(slot, P.Wake),
  ])
  const workers = Array.from({ length: MAX_WORKERS }, (_, worker): [string, number] => [
    `Worker ${worker}`,
    words[WORKER_BASE + worker * W.WORDS + W.Wake]!,
  ])
  return new Map(processes.concat(workers))
}
/** Two threads that wait for the disk, and what was in the tables when it was lost. */
export class DiskLoss {
  private readonly before: ReadonlyMap<string, number>
  /** `taken` is the one that the disk Worker has taken off the list and not woken. */
  constructor(
    { world }: Hand,
    private readonly listed: Task,
    taken: Task,
  ) {
    for (const { slot } of [listed, taken])
      if (!waitsForDisk(world, slot)) throw new Error(`thread ${slot} does not wait for the disk`)
    const [word, bit] = placeOnList(taken.slot)
    world.words[word]! &= ~bit
    if (waitsForDisk(world, taken.slot) || !waitsForDisk(world, listed.slot))
      throw new Error("the list has the wrong thread")
    this.before = wakeWords(world)
  }
  /** What is still to be done once everybody has been told. */
  notDone({ world }: Hand): readonly string[] {
    const now = wakeWords(world)
    const asleep = Array.from(this.before.keys()).filter(
      (who) => now.get(who) === this.before.get(who),
    )
    return (asleep.length === 0 ? [] : [`nobody has woken ${asleep.join(", ")}`]).concat(
      waitsForDisk(world, this.listed.slot) ? ["a thread still waits for the disk"] : [],
    )
  }
}
/** Reads from the first file as `task`, up to where it waits for the disk. */
export function readsFromDisk(h: Hand, task: Task): void {
  const { seat } = h.world
  const { proc } = seat
  seat.proc = task
  try {
    waits(() => read(h, 0, 100))
  } finally {
    seat.proc = proc
  }
}
