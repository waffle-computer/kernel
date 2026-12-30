/** Processes in different words of each wait mask, polling the same open files. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { KernelRows } from "../core.ts"
import { I, P, PIPE_BASE } from "../../../kernel/tables/layout.ts"
import { Socket } from "../../../kernel/tables/rows.ts"
import { NetErrno } from "../../../kernel/tables/sockets.ts"
import { makeWorld } from "../world.ts"
import type { Findings } from "./findings.ts"
import { socketWord } from "./gateways.ts"
import type { Asked } from "./polling.ts"
import { childOf } from "./relatives.ts"
import { onWakes, secondThread, Talker } from "./talker.ts"

const PER_WORD = KernelRows.MOST_PROCS / KernelRows.MASK_WORDS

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
  // Only the observers inherit the sockets. The intervening processes need no open files.
  const empty = tasks[2]!
  const waiting = Array.from({ length: KernelRows.MASK_WORDS }, (_, i) => {
    for (let n = 1; i > 0 && n < PER_WORD; n++) childOf(h, empty)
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

/** A blocking call shares a mask with pollers. Check it before recv can retry and end its wait. */
export function resetDuringRead({ f, h }: Talker, fd: number, reset: () => void): void {
  const { kernel } = h.world
  const thread = secondThread(h)
  const reader = new Talker(f, h, thread)
  const pipe = socketWord(kernel, h.task.slot, fd, Socket.In) - 1
  const list = PIPE_BASE + pipe * I.WORDS + I.ReadWait
  const word = list + Math.floor(thread.slot / PER_WORD)
  const bit = 1 << (thread.slot % PER_WORD)
  const waits = onWakes(reader, () => {
    f.isTrue("recv joined the wait list", (kernel.words[word]! & bit) !== 0)
    reset()
    f.equal("the mask with the blocking reader was cleared", kernel.words[word], 0)
  })
  f.equal("blocked receive", reader.receive(fd), NetErrno.CONNRESET)
  f.equal("receive waited once", waits(), 1)
}
