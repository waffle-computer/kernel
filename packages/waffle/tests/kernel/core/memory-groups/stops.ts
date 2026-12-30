/**
 * A Worker that ends in the middle of each call, before every one of its stores. The page takes its change back, ends its processes
 * and hears that nobody can write for them. The table must be right after each of these, and nothing may be left over.
 */
import {
  GroupRow,
  GroupRowKind,
  GroupsHead,
  MOST_LOSSES,
  MOST_TIMES,
} from "../../../../kernel/core/memory-groups.ts"
import { SpawnHow } from "../../../../kernel/core/shared-numbers.ts"
import { P, PAGE_OWNER, ProcState } from "../../../../kernel/tables/layout.ts"
import { FAR, group, ONE, TWO, WORD } from "./cases.ts"
import { MEMORY_PAGES, Play, STRIDE_PAGES } from "./play.ts"
import { brokenTable, memberAt, rowsOf, rowWord, slots } from "./table.ts"
import { BOTH, FIRST, type GroupCalls, NOW, SECOND, Workers } from "./workers.ts"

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
  /** The page makes this call in truth. So that is cut short too, and calls once more, because nobody buries it. */
  readonly isPages?: boolean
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
/** One of each Worker waits for the same word. */
function waiting(play: Play): void {
  group(play, ONE, TWO, FAR)
  for (const slot of [TWO, FAR]) play.waits(slot, WORD)
}
const several = true
const runnerGone = (calls: GroupCalls, caller: number, { runner }: Made): number =>
  calls.runner_gone(caller, runner, NOW)
export const STOPS: Readonly<Record<string, Stop>> = {
  "begin a memory group": {
    prepare(play) {
      play.start(ONE)
      play.workers.giveMemory(ONE, MEMORY_PAGES)
    },
    call: (calls, caller) => calls.open_group(caller),
  },
  "start a process in a memory group": {
    prepare: (play) => group(play, ONE),
    call: (calls, caller) => calls.spawn_child(caller, NOW, SpawnHow.SHARES_MEMORY, 0, 0, 0),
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
  "leave a group for a memory of one's own": {
    prepare: (play) => (group(play, ONE), play.join(ONE, TWO), undefined),
    by: TWO,
    call: (calls, caller) => calls.release_memory(caller),
    several,
  },
  "the program of a member ends": {
    prepare: crowded,
    call: (calls, caller) => calls.end(caller, 0, NOW),
    several,
  },
  "the program of the last member ends": {
    prepare: (play) => (group(play, ONE), play.create(ONE, 8), undefined),
    call: (calls, caller) => calls.end(caller, 0, NOW),
    several,
  },
  "a program ends when the numbers of losses are used up": {
    prepare(play) {
      const made = crowded(play)
      play.over(TWO)
      play.workers.words[GroupsHead.Losses] = MOST_LOSSES
      return made
    },
    call: (calls, caller) => calls.end(caller, 0, NOW),
    several,
  },
  "a member goes on with another program": {
    prepare: (play) => (crowded(play), play.asksForNext(ONE, SECOND)),
    call: (calls, caller) => calls.end(caller, 0, NOW),
    several,
  },
  "a member without a runner goes on with another program": {
    prepare(play) {
      group(play, ONE)
      play.join(ONE, TWO)
      play.asksForNext(TWO, SECOND)
    },
    by: TWO,
    call: (calls, caller) => calls.end(caller, 0, NOW),
    several,
  },
  "the runner of a program is gone that is over": {
    prepare(play) {
      const made = crowded(play)
      play.over(FAR)
      return { ...made, runner: play.books.runners.get(FAR)! }
    },
    call: runnerGone,
    isPages: true,
    several,
  },
  "the runner of a program is gone that is not over": {
    prepare: (play) => ({ ...crowded(play), runner: play.books.runners.get(FAR)! }),
    call: runnerGone,
    isPages: true,
  },
  "the runner of a program is gone whose process waits for the next one": {
    prepare(play) {
      const made = crowded(play)
      play.exec(FAR, SECOND)
      return { ...made, runner: play.books.runners.get(FAR)! }
    },
    call: runnerGone,
    isPages: true,
    several,
  },
  "tell the Worker of a member to stop": {
    prepare: crowded,
    call: (calls, caller) => calls.condemn(caller, SECOND, NOW),
    several,
    isPages: true,
  },
  "the Worker of a member is gone that nobody told to stop": {
    prepare: crowded,
    call: (calls, caller) => calls.bury(caller, SECOND, NOW),
    several,
    isPages: true,
  },
  "the last who can write for a member is gone": {
    prepare(play) {
      const made = crowded(play)
      play.condemn(SECOND)
      play.runnerGone(FAR)
      return made
    },
    call: (calls, caller) => calls.bury(caller, SECOND, NOW),
    several,
    isPages: true,
  },
  "the Worker of a member is gone, whose process goes on with another program": {
    prepare(play) {
      const made = crowded(play)
      play.asksForNext(FAR, FIRST)
      play.condemn(SECOND)
      play.runnerGone(FAR)
      return made
    },
    call: (calls, caller) => calls.bury(caller, SECOND, NOW),
    several,
    isPages: true,
  },
  "the Worker of a member is gone, whose process wanted its next program there": {
    prepare(play) {
      const made = crowded(play)
      play.asksForNext(FAR, SECOND)
      play.condemn(SECOND)
      play.runnerGone(FAR)
      return made
    },
    call: (calls, caller) => calls.bury(caller, SECOND, NOW),
    several,
    isPages: true,
  },
  "wait for a word in a memory group": {
    prepare: (play) => (group(play, ONE, FAR), play.waits(FAR, WORD)),
    call: (calls, caller) => calls.enter_wait(caller, WORD),
  },
  "wake two members": {
    prepare: (play) => waiting(play),
    call: (calls, caller) => calls.wake_at(caller, WORD, 2),
  },
  "a member goes on that somebody woke": {
    prepare: (play) => (waiting(play), play.wakes(ONE, WORD), undefined),
    by: TWO,
    call: (calls, caller) => calls.leave_wait(caller),
  },
  "a member ends while it waits": {
    prepare: (play) => waiting(play),
    by: TWO,
    call: (calls, caller) => calls.end(caller, 0, NOW),
    several,
  },
  "the Worker of a member is gone that waits": {
    prepare: (play) => waiting(play),
    call: (calls, caller) => calls.bury(caller, SECOND, NOW),
    several,
    isPages: true,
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
const everybody: ReadonlySet<number> = new Set(slots)
/** Tells the page that the runners of all programs are gone that are over, and `look` hears of each. */
function endRunners({ words, page: [page, caller] }: Workers, look: (when: string) => void): void {
  for (const slot of slots) {
    const { runner, lostAt } = memberAt(words, slot)
    if (runner === 0 || lostAt === 0) continue
    page.runner_gone(caller, runner, NOW)
    look(`the runner of ${slot} is gone`)
  }
}
/** The first Worker is lost, whether or not the page tells it to stop before that. */
function loseFirst(
  workers: Workers,
  isTold: boolean,
  look: (when: string, ending?: ReadonlySet<number>) => void,
): void {
  look("after the repair", everybody)
  if (isTold) {
    const [page, caller] = workers.page
    page.condemn(caller, FIRST, NOW)
    look("it is told to stop")
  }
  workers.bury(FIRST)
  look("it is gone")
  endRunners(workers, look)
}
/** The others end by themselves if they can. Then the page ends whoever is left, and some of them may have gone on until then. */
function endOthers(workers: Workers): readonly string[] {
  const { words } = workers
  const [page, caller] = workers.page
  for (const slot of slots) {
    if (workers.of(slot, P.State) !== ProcState.Running) continue
    if (workers.of(slot, P.Worker) !== SECOND || workers.isDead(SECOND)) continue
    const [calls, own] = workers.by(slot)
    calls.end(own, 0, NOW)
  }
  const nobodyLooks = (): void => {}
  for (const worker of BOTH.concat(BOTH)) {
    endRunners(workers, nobodyLooks)
    page.condemn(caller, worker, NOW)
    workers.repair(worker)
    workers.bury(worker)
  }
  endRunners(workers, nobodyLooks)
  // A next program may still wait for a Worker.
  for (const slot of slots) {
    if (workers.of(slot, P.State) !== ProcState.Ready) continue
    workers.take(slot, FIRST)
    const [calls, own] = workers.by(slot)
    calls.end(own, 0, NOW)
  }
  const play = new Play(workers)
  play.nothingLeft()
  return play.wrong.concat(brokenTable(words))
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
    const say = (when: string, lines: readonly string[]): void =>
      void wrong.push(...lines.map((line) => `stopped at ${steps}, ${when}: ${line}`))
    const look = (when: string, ending?: ReadonlySet<number>): void =>
      say(when, brokenTable(workers.words, ending))
    for (const isTold of [false, true]) {
      workers.restore(before)
      isOver = !workers.stopAt(steps, act)
      workers.repair(FIRST)
      const isUndone = workers.isAs(before)
      if (isUndone && !isTold) undone++
      if (!isUndone && !stop.several && !workers.isAs(after)) say("then", ["it is half done"])
      loseFirst(workers, isTold, look)
      say("in the end", endOthers(workers))
    }
  }
  return { steps, undone, wrong: wrong.map((line) => `${name}: ${line}`) }
}
/** Whether each process is there, where, and what it is to do next. */
const livesOf = (workers: Workers): string =>
  slots
    .map((slot) => [P.State, P.Worker, P.Job].map((field) => workers.of(slot, field)).join(" "))
    .join()
/** The page is cut short in the call. It makes it once more, and then everything is as after one that nobody has cut. */
function tryPage(code: WebAssembly.Module, name: string, stop: Stop): Tried {
  const workers = new Workers(code)
  const play = new Play(workers)
  const made: Made = { area: 0, token: 0, runner: 0, ...stop.prepare?.(play) }
  const act = (): unknown => stop.call(...workers.page, made)
  const wrong: string[] = []
  const before = workers.save()
  act()
  const lives = livesOf(workers)
  let steps = 0
  for (let isOver = false; !isOver; steps++) {
    const say = (when: string, lines: readonly string[]): void =>
      void wrong.push(...lines.map((line) => `stopped at ${steps}, ${when}: ${line}`))
    workers.restore(before)
    isOver = !workers.stopAt(steps, act)
    workers.repair(PAGE_OWNER)
    act()
    say("once more", brokenTable(workers.words))
    if (livesOf(workers) !== lives) say("once more", [`${livesOf(workers)} instead of ${lives}`])
    say("in the end", endOthers(workers))
  }
  return { steps, undone: 0, wrong: wrong.map((line) => `the page, ${name}: ${line}`) }
}
export function stopEverywhere(code: WebAssembly.Module): Tried {
  const stops = Object.entries(STOPS)
  const all = stops
    .map(([name, stop]) => tryStop(code, name, stop))
    .concat(
      stops.filter(([, stop]) => stop.isPages).map(([name, stop]) => tryPage(code, name, stop)),
    )
  return {
    steps: all.reduce((sum, { steps }) => sum + steps, 0),
    undone: all.reduce((sum, { undone }) => sum + undone, 0),
    wrong: all.flatMap(({ wrong }) => wrong),
  }
}
