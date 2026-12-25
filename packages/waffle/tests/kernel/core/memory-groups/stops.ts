/**
 * A Worker that ends in the middle of each call, before every one of its stores. The other Worker takes its change back, ends its
 * processes and hears that nobody can write for them. The table must be right after each of these, and nothing may be left over.
 */
import {
  GroupRow,
  GroupRowKind,
  GroupsHead,
  MOST_LOSSES,
  MOST_TIMES,
} from "../../../../kernel/core/memory-groups.ts"
import { P } from "../../core.ts"
import { FAR, group, ONE, TWO } from "./cases.ts"
import { MEMORY_PAGES, Play, STRIDE_PAGES } from "./play.ts"
import { brokenTable, memberAt, PROCESSES, rowsOf, rowWord } from "./table.ts"
import { FIRST, type GroupCalls, workerOf, Workers } from "./workers.ts"

/** What a case has made before the call. */
interface Made {
  readonly area: number
  readonly token: number
  readonly runner: number
}
interface Stop {
  prepare?(play: Play): Partial<Made> | void
  /** Which process of the first Worker makes the call. */
  readonly by?: number
  call(calls: GroupCalls, caller: number, made: Made): unknown
  /** It is several changes, each whole in itself. */
  readonly several?: boolean
}
/** Two of the first Worker and one of the second, with an area that the last one only knows, and a publication of it. */
function shared(play: Play): Partial<Made> & Pick<Made, "area"> {
  group(play, ONE, TWO, FAR)
  const area = play.create(ONE, 100)
  return { area, token: play.publish(ONE, area) }
}
/** Many rows of all kinds, so that an end takes many steps. */
function crowded(play: Play): Partial<Made> {
  const made = shared(play)
  for (const slot of [ONE, TWO, FAR]) {
    const own = play.create(slot, 5000)
    play.publish(slot, own, 5)
    play.grow(slot, 70)
  }
  const pinned = play.create(ONE, 8)
  play.pin(ONE, pinned)
  play.attach(FAR, made.area)
  return made
}
const several = true
export const STOPS: Readonly<Record<string, Stop>> = {
  "begin a memory group": {
    prepare({ workers }) {
      const [calls, caller] = workers.by(ONE)
      calls.add_memory(caller, MEMORY_PAGES)
    },
    call: (calls, caller) => calls.open_group(caller),
  },
  "join a memory group": {
    prepare: (play) => group(play, ONE),
    call: (calls, caller) => calls.join_group(caller, TWO),
  },
  "a number for a runner": {
    prepare: (play) => group(play, ONE),
    call: (calls, caller) => calls.new_runner(caller),
  },
  "the first pages of a program": {
    prepare: (play) => (group(play, FAR), play.join(FAR, ONE), undefined),
    call: (calls, caller) => calls.place_pages(caller, 99, 3),
  },
  "more pages behind the own ones": {
    prepare: shared,
    call: (calls, caller) => calls.grow_pages(caller, 2),
  },
  "more pages elsewhere": {
    prepare: (play) => group(play, ONE, TWO),
    call: (calls, caller) => calls.grow_pages(caller, STRIDE_PAGES),
  },
  "make an area": {
    prepare: shared,
    call: (calls, caller) => calls.create_area(caller, 700, 256),
  },
  "attach an area": {
    prepare: shared,
    by: TWO,
    call: (calls, caller, { area }) => calls.attach_area(caller, area),
  },
  "attach an area once more": {
    prepare: shared,
    call: (calls, caller, { area }) => calls.attach_area(caller, area),
  },
  "give an area back": {
    prepare: (play) => (group(play, ONE, FAR), { area: play.create(ONE, 8) }),
    call: (calls, caller, { area }) => calls.detach_area(caller, area),
    several,
  },
  "give an area back that a lost member knows": {
    prepare(play) {
      group(play, ONE, FAR)
      const area = play.create(ONE, 8)
      play.over(FAR)
      return { area }
    },
    call: (calls, caller, { area }) => calls.detach_area(caller, area),
    several,
  },
  "pin an area": {
    prepare: shared,
    call: (calls, caller, { area }) => calls.pin_area(caller, area),
  },
  "take a pin away": {
    prepare(play) {
      group(play, ONE, FAR)
      const area = play.create(ONE, 8)
      play.pin(ONE, area)
      play.detach(ONE, area)
      return { area }
    },
    call: (calls, caller, { area }) => calls.unpin_area(caller, area),
    several,
  },
  "publish an area": {
    prepare: shared,
    call: (calls, caller, { area }) => calls.publish_area(caller, area, 4, 5),
  },
  "open a publication": {
    prepare: shared,
    by: TWO,
    call: (calls, caller, { token }) => calls.open_publication(caller, token, 1),
  },
  "withdraw a publication": {
    prepare(play) {
      const made = shared(play)
      play.detach(ONE, made.area)
      return made
    },
    call: (calls, caller, { token }) => calls.withdraw_area(caller, token),
    several,
  },
  "a row that comes back for the last time": {
    prepare(play) {
      const { words } = play.workers
      group(play, ONE)
      for (const { row, kind } of rowsOf(words))
        if (kind === GroupRowKind.Free) words[rowWord(words, row, GroupRow.Times)] = MOST_TIMES
      return { area: play.create(ONE, 8) }
    },
    call: (calls, caller, { area }) => calls.detach_area(caller, area),
    several,
  },
  "leave a memory group": {
    prepare: crowded,
    call: (calls, caller) => calls.leave_group(caller, ONE),
    several,
  },
  "leave a memory group as the last one": {
    prepare: (play) => (group(play, ONE), play.create(ONE, 8), undefined),
    call: (calls, caller) => calls.leave_group(caller, ONE),
    several,
  },
  "leave when the numbers of losses are used up": {
    prepare(play) {
      const made = crowded(play)
      play.over(TWO)
      play.workers.words[GroupsHead.Losses] = MOST_LOSSES
      return made
    },
    call: (calls, caller) => calls.leave_group(caller, ONE),
    several,
  },
  "a runner is gone": {
    prepare(play) {
      const made = crowded(play)
      play.over(FAR)
      return { ...made, runner: play.books.runners.get(FAR)! }
    },
    call: (calls, caller, { runner }) => calls.runner_gone(caller, runner),
    several,
  },
  "the last who can write is gone": {
    prepare(play) {
      group(play, FAR)
      play.create(FAR, 8)
      play.holdRow(FAR)
      play.over(FAR)
      play.runnerGone(FAR)
    },
    call: (calls, caller) => calls.holder_gone(caller, FAR),
    several,
  },
  "pages for a member while others are lost": {
    prepare: (play) => (group(play, ONE, TWO), play.over(TWO)),
    call: (calls, caller) => calls.grow_pages(caller, STRIDE_PAGES),
  },
}

interface Tried {
  readonly steps: number
  readonly undone: number
  readonly wrong: readonly string[]
}
/** The first Worker is lost: its processes end one after the other, and at last nobody can write for them. */
function bury(workers: Workers, look: (when: string, ending: ReadonlySet<number>) => void): void {
  const [calls, caller] = workers.by(FAR)
  const all = Array.from({ length: PROCESSES }, (_, slot) => memberAt(workers.words, slot))
  const lost = all.filter(({ slot, memory }) => memory >= 0 && workerOf(slot) === FIRST)
  const ending = new Set(lost.map(({ slot }) => slot))
  look("after the repair", ending)
  for (const { slot } of lost) workers.put(slot, P.HeldBy, FIRST + 1)
  for (const { slot } of lost) {
    calls.leave_group(caller, slot)
    workers.endAlone(slot)
    ending.delete(slot)
    look(`${slot} is over`, ending)
  }
  for (const { slot, runner } of lost) {
    calls.holder_gone(caller, slot)
    look(`the Worker of ${slot} is gone`, ending)
    if (runner !== 0) calls.runner_gone(caller, runner)
    look(`the runner of ${slot} is gone`, ending)
  }
}
/** The others end too, and then nothing is left. */
function endOthers(workers: Workers): readonly string[] {
  const [calls, caller] = workers.by(FAR)
  for (let slot = 0; slot < PROCESSES; slot++) {
    const { runner } = memberAt(workers.words, slot)
    calls.leave_group(caller, slot)
    workers.endAlone(slot)
    calls.holder_gone(caller, slot)
    if (runner !== 0) calls.runner_gone(caller, runner)
  }
  const play = new Play(workers)
  play.nothingLeft()
  return play.wrong.concat(brokenTable(workers.words))
}
function tryStop(code: WebAssembly.Module, name: string, stop: Stop): Tried {
  const workers = new Workers(code)
  const play = new Play(workers)
  const made: Made = { area: 0, token: 0, runner: 0, ...stop.prepare?.(play) }
  const act = (): unknown => stop.call(...workers.by(stop.by ?? ONE), made)
  const wrong = play.wrong.map((line) => `before it: ${line}`)
  const before = workers.save()
  act()
  const after = workers.save()
  if (workers.isAs(before)) wrong.push("it changes nothing")
  let [steps, undone] = [0, 0]
  for (let isOver = false; !isOver; steps++) {
    workers.restore(before)
    isOver = !workers.stopAt(steps, act)
    const say = (when: string, lines: readonly string[]): void =>
      void wrong.push(...lines.map((line) => `stopped at ${steps}, ${when}: ${line}`))
    workers.repair()
    const isUndone = workers.isAs(before)
    if (isUndone) undone++
    if (!isUndone && !stop.several && !workers.isAs(after)) say("then", ["it is half done"])
    bury(workers, (when, ending) => say(when, brokenTable(workers.words, ending)))
    say("in the end", endOthers(workers))
  }
  return { steps, undone, wrong: wrong.map((line) => `${name}: ${line}`) }
}
export function stopEverywhere(code: WebAssembly.Module): Tried {
  const all = Object.entries(STOPS).map(([name, stop]) => tryStop(code, name, stop))
  return {
    steps: all.reduce((sum, { steps }) => sum + steps, 0),
    undone: all.reduce((sum, { undone }) => sum + undone, 0),
    wrong: all.flatMap(({ wrong }) => wrong),
  }
}
