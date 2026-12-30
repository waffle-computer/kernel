/** Processes in different words of each wait mask, polling the same open files. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { KernelRows } from "../core.ts"
import { P } from "../../../kernel/tables/layout.ts"
import { makeWorld } from "../world.ts"
import type { Findings } from "./findings.ts"
import type { Asked } from "./polling.ts"
import { childOf } from "./relatives.ts"
import { Talker } from "./talker.ts"

export function crowded(f: Findings): Talker {
  const h = new Hand(false).with(makeWorld(false, undefined, KernelRows.MOST_PROCS))
  return new Talker(f, h)
}

/** Fill every usable pair. The last few pipes are reserved for the page. */
export function capacity({ h }: Talker): number {
  return (h.world.at.pipes - KernelRows.Kept.Pipes) / 2
}

/** Verify every wake word before returning the last process to poll again. */
export function polling({ f, h }: Talker, questions: readonly Asked[]): () => Talker {
  const { kernel, tasks } = h.world
  const perWord = KernelRows.MOST_PROCS / KernelRows.MASK_WORDS
  // Only the observers inherit the sockets. The intervening processes need no open files.
  const empty = tasks[2]!
  const waiting = Array.from({ length: KernelRows.MASK_WORDS }, (_, i) => {
    for (let n = 1; i > 0 && n < perWord; n++) childOf(h, empty)
    const child = childOf(h, h.task)
    const observer = new Talker(f, h, child)
    f.equal("poll sleeps", observer.program.poll(...questions), undefined)
    return { slot: child.slot, wake: kernel.proc(child.slot, P.Wake), observer }
  })
  return () => {
    for (const { slot, wake } of waiting)
      f.isTrue(`process ${slot} is awake`, kernel.proc(slot, P.Wake) !== wake)
    return waiting.at(-1)!.observer
  }
}
