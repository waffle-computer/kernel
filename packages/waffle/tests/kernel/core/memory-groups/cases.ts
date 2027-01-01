/** What the calls for memory groups do, case by case. `Play` looks at the whole table after each of them. */
import {
  GroupRow,
  GroupRowKind,
  GroupsHead,
  MemberField,
  MOST_LOSSES,
  MOST_TIMES,
} from "../../../../kernel/core/memory-groups.ts"
import { SpawnHow, Step } from "../../../../kernel/core/shared-numbers.ts"
import { WaitResult } from "../../../../kernel/tables/process.ts"
import {
  Errno,
  MemoryState,
  G,
  Job,
  M,
  MAX_MEMORIES,
  P,
  Signal,
} from "../../../../kernel/tables/layout.ts"
import { MEMORY_PAGES, Play, STRIDE_PAGES } from "./play.ts"
import { HOST, memoryWord, rowAt, rowsOf, rowWord } from "./table.ts"
import { AREA } from "../../../../kernel/core/area.ts"
import { FIRST, MEMBERS, NOW, ROWS, SECOND, Workers } from "./workers.ts"

type Equal = (what: string, got: unknown, want: unknown) => void
type Case = (play: Play, equal: Equal, code: WebAssembly.Module) => void
/** Processes of the first Worker, and one of the second. */
export const [ONE, TWO, THREE, FAR] = [0, 1, 2, 4] as const
const KIB = 1024
const { STAGE_BYTES } = AREA
/** Places that programs wait for. */
export const WORD = 64
const OTHER_WORD = 128
const { SRCH, INVAL, BADF, NOMEM, AGAIN, EXIST, BUSY, NOSYS } = Errno

/** A group of these processes, each with pages and a Worker. */
export function group(play: Play, first: number, ...others: readonly number[]): void {
  play.begin(first)
  for (const child of others) play.join(first, child)
  for (const slot of [first].concat(others)) play.settle(slot, 1)
}
const kept = (play: Play): number =>
  rowsOf(play.workers.words).filter(({ kind }) => kind === GroupRowKind.Kept).length

/** No other one gets this number in a case. */
const LAST_RUNNER = 99
/** A child of the first process ends in the row behind the page's agent, which has the last one that is in use. Its runner is left. */
function overBehindAll({ workers }: Play, equal: Equal): number {
  const [calls, caller] = workers.by(ONE)
  const share = (): number => calls.spawn_child(caller, NOW, SpawnHow.SHARES_MEMORY, 0, 0, 0)
  const last = workers.into(HOST + 1, share)
  equal("its row", last, HOST + 1)
  workers.put(last, P.Worker, FIRST)
  const [, its] = workers.by(last)
  equal("its pages", calls.place_pages(its, LAST_RUNNER, 1) > 0, true)
  equal("its end", calls.end(its, 0, NOW), 0)
  equal("rows that are in use", workers.words[G.ProcHigh], last)
  return last
}

export const CASES: Readonly<Record<string, Case>> = {
  "a page without groups"(_, equal, code) {
    const workers = new Workers(code, { rows: 0, members: 0 })
    const [host, agent] = workers.by(HOST)
    equal("a process", host.spawn_child(agent, NOW, 0, 0, 0, 0), ONE)
    workers.put(ONE, P.Worker, FIRST)
    const [calls, caller] = workers.by(ONE)
    const memory = workers.giveMemory(ONE, MEMORY_PAGES)
    equal("open_group", calls.open_group(caller), -NOSYS)
    equal("grow_pages", calls.grow_pages(caller, 1), -SRCH)
    equal("attach_area", calls.attach_area(caller, 40), -SRCH)
    const shares = calls.spawn_child(caller, NOW, SpawnHow.SHARES_MEMORY, 0, 0, 0)
    equal("a child in its memory", shares, -INVAL)
    equal("runner_gone", calls.runner_gone(caller, 1, NOW), 0)
    equal("its end", calls.end(caller, 0, NOW), 0)
    equal("its memory", workers.stateOf(memory), MemoryState.Free)
  },
  "a process without a memory, and one that begins twice"(play, equal) {
    play.start(ONE)
    const [calls, caller] = play.workers.by(ONE)
    equal("without a memory", calls.open_group(caller), -INVAL)
    play.begin(ONE)
    equal("a second time", calls.open_group(caller), -INVAL)
  },
  /** It has a memory with threads, and an end that is none of a group. */
  "a program with threads is in no group"(play, equal) {
    play.start(ONE)
    const [calls, caller] = play.workers.by(ONE)
    const memory = play.workers.giveMemory(ONE, MEMORY_PAGES)
    equal("grow_pages", calls.grow_pages(caller, 1), -SRCH)
    play.join(ONE, TWO)
    play.over(ONE)
    equal("its memory", play.workers.stateOf(memory), MemoryState.Free)
  },
  "the kernel shows its bytes to no member, because others see its memory"(play, equal) {
    play.start(ONE)
    const [calls, caller] = play.workers.by(ONE)
    play.workers.put(ONE, P.Executed, 1)
    const [from, to] = [0, 1]
    equal("a pipe", calls.pipe(caller, 0) >= 0, true)
    for (let step = 0; step < 4; step++)
      equal(
        "a write",
        play.workers.both(caller, calls.write(caller, to, -1, STAGE_BYTES, Step.MORE))[1],
        STAGE_BYTES,
      )
    const read = (): number =>
      play.workers.both(
        caller,
        calls.read(caller, from, 4 * STAGE_BYTES, Step.MORE | Step.IN_PLACE),
      )[1]
    equal("alone", read(), 4 * STAGE_BYTES)
    play.begin(ONE)
    equal("in a group", read(), STAGE_BYTES)
  },
  "so many members and no more"(play, equal) {
    play.begin(ONE)
    for (let child = 1; child < MEMBERS; child++) equal("joins", play.join(ONE, child), child)
    equal("one too many", play.join(ONE, MEMBERS), -AGAIN)
    play.over(TWO)
    equal("in the place of another", play.join(ONE, MEMBERS), MEMBERS)
  },
  "a runner has a number, and there is one at a time"(play, equal) {
    play.begin(ONE)
    const [calls, caller] = play.workers.by(ONE)
    equal("no number", calls.place_pages(caller, 0, 1), -INVAL)
    equal("no pages", calls.place_pages(caller, 1, 0), -INVAL)
    equal("more than there can be", calls.place_pages(caller, 1, 65536), -NOMEM)
    equal("nobody has it then", play.workers.of(ONE, MemberField.Runner), 0)
    play.settle(ONE, 1)
    equal("a second one", calls.place_pages(caller, 77, 1), -BUSY)
    equal("one that nobody has", calls.runner_gone(caller, 77, NOW), 0)
    equal("no number at all", calls.runner_gone(caller, 0, NOW), 0)
  },
  "the numbers of runners begin again"(play, equal) {
    play.workers.words[GroupsHead.Runners] = -2
    const [calls, caller] = play.workers.by(ONE)
    const numbers = [0, 1, 2].map(() => play.workers.both(caller, calls.new_runner(caller))[1])
    equal("they are", numbers.join(), [2 ** 32 - 1, 1, 2].join())
  },
  "pages go behind the own ones, and others begin elsewhere"(play, equal) {
    group(play, ONE, TWO)
    for (const slot of [ONE, TWO, ONE, TWO]) play.grow(slot, 3)
    const places = `Pages ${STRIDE_PAGES} 7, Pages ${2 * STRIDE_PAGES} 7`
    equal("the parts", play.placesOf(ONE), places)
    // There is no room behind the own ones, and no whole stride is free.
    play.grow(ONE, STRIDE_PAGES)
    const behind = 2 * STRIDE_PAGES + 7
    equal("elsewhere", play.placesOf(ONE), `${places}, Pages ${behind} ${STRIDE_PAGES}`)
  },
  "small areas share a page"(play, equal) {
    group(play, ONE)
    const [first, second, third] = [100, 64, 1].map((bytes) => play.create(ONE, bytes))
    const at = (handle?: number): number => play.books.areas.get(handle!)!.at
    equal("the second", at(second) - at(first), 128)
    equal("the third", at(third) - at(second), 64)
    const aligned = play.create(ONE, 10, 4 * KIB)
    equal("one with a place of its own", at(aligned) - at(first), 4 * KIB)
    play.detach(ONE, second!)
    equal("in a gap", at(play.create(ONE, 60)), at(first) + 128)
  },
  "the length and the step of an area"(play, equal) {
    group(play, ONE)
    for (const bytes of [0, 2 ** 31, 2 ** 32 - 1])
      equal(`${bytes} bytes`, play.create(ONE, bytes), -INVAL)
    for (const align of [0, 3, 48, 128 * KIB])
      equal(`at ${align}`, play.create(ONE, 8, align), -INVAL)
    equal("too long", play.create(ONE, 2 ** 31 - 1), -NOMEM)
  },
  "a memory that is full"(play, equal) {
    group(play, ONE)
    for (const pages of [16, 1])
      for (let had = 0; had < MEMORY_PAGES && play.grow(ONE, pages) >= 0; had += pages);
    equal("an area", play.create(ONE, 1), -NOMEM)
    equal("one more page", play.grow(ONE, 1), -NOMEM)
    play.join(ONE, TWO)
    equal("room for a program", play.settle(TWO, 1), -NOMEM)
    equal("its runner", play.workers.of(TWO, MemberField.Runner), 0)
  },
  /** Areas are not counted, so they still find room when a program doesn't. */
  "all members together have so many pages, and no more"(play, equal) {
    play.workers.words[GroupsHead.MostMemberPages] = 20
    group(play, ONE, TWO)
    equal("some", play.grow(ONE, 14) >= 0, true)
    equal("more than is left", play.grow(TWO, 5), -NOMEM)
    equal("just as many as are left", play.grow(TWO, 4) >= 0, true)
    equal("one more", play.grow(ONE, 1), -NOMEM)
    equal("an area", play.create(ONE, 30 * 64 * KIB) > 0, true)
    play.join(ONE, THREE)
    equal("room for a program", play.settle(THREE, 1), -NOMEM)
    equal("its runner", play.workers.of(THREE, MemberField.Runner), 0)
    group(play, FAR)
    equal("another group", play.grow(FAR, 19) >= 0, true)
    play.over(TWO)
    equal("while its runner is there", play.grow(ONE, 1), -NOMEM)
    play.runnerGone(TWO)
    equal("what it had", play.grow(ONE, 5) >= 0, true)
    equal("and no more", play.grow(ONE, 1), -NOMEM)
  },
  "a page says how many pages members may have"(_, equal, code) {
    const most = (memberPages?: number): number =>
      new Workers(code, { rows: ROWS, members: MEMBERS, memberPages }).words[
        GroupsHead.MostMemberPages
      ]!
    equal("so many", most(16), 16)
    equal("all that there are", most(), 65536)
  },
  "one group gets half of the rows, and no rows are left"(play, equal) {
    group(play, ONE)
    const area = play.create(ONE, 8)
    let count = 0
    while (play.publish(ONE, area) >= 0) count++
    equal("publications", count, ROWS / 2 - 3)
    equal("another area", play.create(ONE, 8), -AGAIN)
    equal("the same once more", play.attach(ONE, area) > 0, true)
    play.join(ONE, TWO)
    equal("for another process", play.attach(TWO, area), -AGAIN)
    play.begin(FAR)
    equal("another group", play.settle(FAR, 1), -AGAIN)
  },
  "a full group leaves rows for others"(_, equal, code) {
    const play = new Play(new Workers(code, { rows: 4 * MAX_MEMORIES, members: MEMBERS }))
    group(play, ONE)
    const area = play.create(ONE, 8)
    while (play.publish(ONE, area) >= 0);
    play.begin(FAR)
    equal("another group", play.settle(FAR, 1) > 0, true)
    play.endAll()
    equal("the table", play.wrong.join(), "")
  },
  "holds are counted"(play, equal) {
    group(play, ONE, TWO)
    const area = play.create(ONE, 8)
    play.attach(ONE, area)
    play.attach(TWO, area)
    equal("the first of two", play.detach(ONE, area), 0)
    equal("the last", play.detach(ONE, area), 0)
    equal("one too many", play.detach(ONE, area), -BADF)
    equal("somebody else's", play.detach(TWO, area), 0)
    equal("when it is gone", play.attach(TWO, area), -BADF)
  },
  "a pin keeps an area for all"(play, equal) {
    group(play, ONE, TWO)
    const area = play.create(ONE, 8)
    equal("without a hold", play.pin(TWO, area), -BADF)
    equal("a pin", play.pin(ONE, area), 0)
    equal("a second one", play.pin(ONE, area), -EXIST)
    play.detach(ONE, area)
    play.over(ONE)
    equal("for whoever is left", play.attach(TWO, area) > 0, true)
    play.detach(TWO, area)
    equal("the end of it", play.unpin(TWO, area), 0)
    equal("a second time", play.unpin(TWO, area), -BADF)
  },
  "a publication outlives whoever made it"(play, equal) {
    group(play, ONE, TWO, FAR)
    const area = play.create(ONE, 1000)
    const [calls, caller] = play.workers.by(ONE)
    equal("without a topic", calls.publish_area(caller, area, 0, 0), -INVAL)
    equal("without a hold", play.publish(TWO, area), -BADF)
    const token = play.publish(ONE, area, 0xffff_fff0, 0xffff_ffff)
    const other = play.publish(ONE, area, 7)
    equal("somebody else's", play.withdraw(TWO, other), -BADF)
    equal("one's own", play.withdraw(ONE, other), 0)
    equal("twice", play.withdraw(ONE, other), -BADF)
    play.over(ONE)
    equal("another topic", play.open(TWO, token, 7), -BADF)
    equal("its number is no area", play.attach(TWO, token), -BADF)
    equal("and an area no publication", play.open(TWO, area, 0xffff_fff0), -BADF)
    equal("the right one", play.open(TWO, token, 0xffff_fff0) > 0, true)
    equal("nobody can withdraw it", play.withdraw(TWO, token), -BADF)
    play.runnerGone(ONE)
    play.over(TWO)
    play.over(FAR)
    equal("with the last member it ends", rowsOf(play.workers.words)[MAX_MEMORIES + 6]!.kind, 0)
  },
  "nobody reaches another group"(play, equal) {
    group(play, ONE)
    group(play, FAR)
    const area = play.create(ONE, 8)
    const token = play.publish(ONE, area)
    equal("attach", play.attach(FAR, area), -BADF)
    equal("open", play.open(FAR, token), -BADF)
    equal("detach", play.detach(FAR, area), -BADF)
    equal("unpin", play.unpin(FAR, area), -BADF)
    equal("withdraw", play.withdraw(FAR, token), -BADF)
    for (const row of [0, 1, MAX_MEMORIES, ROWS, ROWS * 2 + 40, 2 ** 32 - 1])
      equal(`row ${row}`, play.attach(ONE, row), -BADF)
  },
  /** The runner of the first may write until it is gone, so what it knows is not for others. */
  "pages of a member are free when nobody can write for it"(play, equal) {
    group(play, ONE, FAR)
    const before = play.placesOf(FAR)
    play.over(ONE)
    equal("while its runner is there", play.placesOf(FAR), before)
    equal("it asks for nothing more", play.grow(ONE, 1), -SRCH)
    equal("nor for a child", play.join(ONE), -INVAL)
    play.runnerGone(ONE)
    equal("then", play.placesOf(FAR), `Pages ${2 * STRIDE_PAGES} 1`)
  },
  "and so are those of one whose Worker was told to stop"(play, equal) {
    for (const isRunnerFirst of [true, false]) {
      group(play, ONE, FAR)
      const before = play.placesOf(FAR)
      play.condemn(FIRST)
      equal("while both are there", play.placesOf(FAR), before)
      if (isRunnerFirst) play.runnerGone(ONE)
      else play.bury(FIRST)
      equal("while one is there", play.placesOf(FAR), before)
      if (isRunnerFirst) play.bury(FIRST)
      else play.runnerGone(ONE)
      equal("then", play.placesOf(FAR), `Pages ${2 * STRIDE_PAGES} 1`)
      play.over(FAR)
      play.runnerGone(FAR)
    }
  },
  "what a lost member knows is kept, and what came later is not"(play, equal) {
    group(play, ONE, TWO)
    const old = play.create(TWO, 100 * KIB)
    play.over(ONE)
    play.detach(TWO, old)
    equal("kept", kept(play), 1)
    const later = play.create(TWO, 100 * KIB)
    const { at } = play.books.areas.get(later)!
    play.detach(TWO, later)
    equal("nothing more", kept(play), 1)
    equal("the same place", play.books.areas.get(play.create(TWO, 100 * KIB))!.at, at)
    play.runnerGone(ONE)
    equal("in the end", kept(play), 0)
  },
  "a lost member hears of every pin"(play, equal) {
    group(play, ONE, TWO)
    play.over(ONE)
    const later = play.create(TWO, 8)
    play.pin(TWO, later)
    play.unpin(TWO, later)
    play.detach(TWO, later)
    equal("kept", kept(play), 1)
    play.runnerGone(ONE)
    equal("in the end", kept(play), 0)
  },
  "of several lost members the last loss counts"(play, equal) {
    group(play, ONE, TWO, THREE)
    play.over(ONE)
    const between = play.create(THREE, 8)
    play.over(TWO)
    play.detach(THREE, between)
    equal("only the second one knows it", kept(play), 1)
    // The other one knows the pages of this one too.
    play.runnerGone(ONE)
    equal("with the pages of the first one", kept(play), 2)
    play.runnerGone(TWO)
    equal("in the end", kept(play), 0)
  },
  "a memory waits for all that were in it"(play, equal) {
    group(play, ONE, TWO)
    const memory = play.books.memoryOf.get(ONE)!
    play.over(ONE)
    play.over(TWO)
    play.begin(FAR)
    equal("a group meanwhile", play.books.memoryOf.get(FAR) === memory, false)
    play.runnerGone(ONE)
    play.runnerGone(TWO)
    play.begin(THREE)
    equal("a group after them", play.books.memoryOf.get(THREE), memory)
  },
  "a group outlives whoever began it"(play, equal) {
    group(play, ONE)
    play.join(ONE, TWO)
    play.over(ONE)
    play.runnerGone(ONE)
    equal("another member", play.join(TWO, ONE), ONE)
    equal("its pages", play.settle(TWO, 1) >= 0, true)
  },
  "a program that needs a memory of its own leaves the group"(play, equal) {
    group(play, ONE)
    play.join(ONE, TWO)
    const memory = play.books.memoryOf.get(TWO)
    play.leaves(TWO)
    play.begin(TWO)
    equal("the same memory", play.books.memoryOf.get(TWO) === memory, false)
    play.over(ONE)
    equal("it goes on", play.settle(TWO, 1) >= 0, true)
  },
  "a member can't be copied"(play, equal) {
    group(play, ONE)
    const [calls, caller] = play.workers.by(ONE)
    equal("fork", calls.fork(caller, NOW), -NOSYS)
  },
  /** Nobody has said a number of a runner yet, so nobody has to hear of its end. */
  "a member that is killed before it has pages is gone at once"(play, equal) {
    group(play, ONE)
    play.join(ONE, TWO)
    play.kill(TWO)
    equal("the next process", play.start(), TWO)
  },
  "nobody gets the row of a process while its runner is there"(play, equal) {
    group(play, ONE, TWO)
    play.over(TWO)
    equal("meanwhile", play.start(), THREE)
    play.runnerGone(TWO)
    equal("then", play.start(), TWO)
  },
  "the next program waits until the runner of the one before is gone"(play, equal) {
    group(play, ONE, TWO)
    const memory = play.books.memoryOf.get(TWO)
    play.exec(TWO, SECOND)
    equal("meanwhile", play.workers.of(TWO, P.Job), Job.None)
    play.runnerGone(TWO)
    equal("then it calls from there", play.workers.whereIs(TWO), SECOND)
    play.begin(TWO)
    equal("in the memory of before", play.books.memoryOf.get(TWO) === memory, false)
  },
  "and until the Worker of the one before is gone"(play, equal) {
    group(play, ONE, TWO)
    play.asksForNext(TWO, SECOND)
    play.condemn(FIRST)
    play.runnerGone(TWO)
    equal("meanwhile", play.workers.of(TWO, P.Job), Job.None)
    play.bury(FIRST)
    equal("then it calls from there", play.canCall(TWO), true)
  },
  /** Its first thread has left that one, so nothing there can write for it. */
  "the next program doesn't wait for a Worker that the one before has left"(play, equal) {
    group(play, ONE, TWO)
    play.exec(TWO, SECOND)
    play.condemn(FIRST)
    play.runnerGone(TWO)
    equal("it goes on", play.canCall(TWO), true)
  },
  "a member without a runner goes on at once"(play, equal) {
    group(play, ONE)
    play.join(ONE, TWO)
    play.exec(TWO, SECOND)
    equal("from there", play.workers.whereIs(TWO), SECOND)
    equal("in no group", play.grow(TWO, 1), -SRCH)
  },
  "a process that waits for its next program can be killed"(play, equal) {
    group(play, ONE, TWO)
    play.exec(TWO)
    play.kill(TWO)
    equal("its row meanwhile", play.start(), THREE)
    play.runnerGone(TWO)
    equal("its row then", play.start(), TWO)
  },
  "a member is over behind all rows that are in use"(play, equal) {
    group(play, ONE, TWO)
    play.losses = MOST_LOSSES - 1
    const area = play.create(ONE, 8)
    const { workers } = play
    const last = overBehindAll(play, equal)
    play.detach(ONE, area)
    equal("an area that it knows stays", kept(play), 1)
    play.over(TWO)
    equal("its loss when the count begins again", workers.of(last, MemberField.LostAt), 1)
    const [page, caller] = workers.page
    equal("its runner is gone", page.runner_gone(caller, LAST_RUNNER, NOW), 0)
    equal("nobody has its row", workers.of(last, MemberField.Runner), 0)
  },
  "a process ends when the runner of its program is lost"(play, equal) {
    group(play, ONE, TWO)
    play.runnerGone(TWO)
    equal("its row", play.start(), TWO)
  },
  /** The last call of the program was for the next one, so that one begins. */
  "a runner is lost after its program has asked for the next one"(play, equal) {
    group(play, ONE, TWO)
    play.asksForNext(TWO, SECOND)
    play.runnerGone(TWO)
    play.over(TWO)
    equal("it goes on", play.canCall(TWO), true)
  },
  /** No signal ends that one, not even SIGKILL. */
  "a runner is lost whose program is process number 1"(play, equal) {
    group(play, ONE)
    const { words, page } = play.workers
    const [calls, caller] = page
    words[G.First] = ONE + 1
    calls.runner_gone(caller, play.books.runners.get(ONE)!, NOW)
    equal("it is told to end", play.workers.of(ONE, P.Kill), Signal.KILL)
    words[G.First] = 0
    play.books.runners.delete(ONE)
    play.over(ONE)
  },
  "members wake each other, and first the one that waits longest"(play, equal) {
    group(play, ONE, TWO, THREE, FAR)
    play.waits(FAR, WORD)
    play.waits(THREE, OTHER_WORD)
    play.waits(TWO, WORD)
    equal("one of two", play.wakes(ONE, WORD, 1), 1)
    equal("the first", play.books.waits.get(FAR)!.isWoken, true)
    play.goesOn(FAR)
    play.waits(FAR, WORD)
    equal("nobody", play.wakes(ONE, WORD, 0), 0)
    equal("all that wait there", play.wakes(ONE, WORD), 2)
    equal("no more", play.wakes(ONE, WORD), 0)
    equal("elsewhere", play.wakes(ONE, OTHER_WORD), 1)
    for (const slot of [TWO, THREE, FAR]) play.goesOn(slot)
  },
  "the same place in another memory is another word"(play, equal) {
    group(play, ONE, TWO)
    group(play, THREE, FAR)
    play.waits(TWO, WORD)
    play.waits(FAR, WORD)
    equal("one of each", play.wakes(ONE, WORD), 1)
    equal("and the other", play.wakes(THREE, WORD), 1)
  },
  "a member waits for one word at a time"(play, equal) {
    group(play, ONE, TWO)
    play.waits(TWO, WORD)
    play.goesOn(TWO)
    play.waits(TWO, OTHER_WORD)
    equal("the first", play.wakes(ONE, WORD), 0)
    play.goesOn(TWO)
    equal("none any more", play.wakes(ONE, OTHER_WORD), 0)
  },
  /** Each of these waits longest when it ends, so a wake that went to it would be lost. */
  "nobody wakes a member that is over"(play, equal) {
    const ends: Readonly<Record<string, () => void>> = {
      "ended by itself": () => play.over(TWO),
      "a signal": () => play.kill(TWO),
      "no runner": () => play.runnerGone(TWO),
      "no Worker": () => (play.condemn(FIRST), play.bury(FIRST)),
    }
    for (const [why, end] of Object.entries(ends)) {
      group(play, FAR, FAR + 1, TWO)
      play.waits(TWO, WORD)
      play.waits(FAR + 1, WORD)
      end()
      equal(`${why}: one that is still there`, play.wakes(FAR, WORD, 1), 1)
      for (const slot of [TWO, FAR + 1, FAR]) if (play.books.lives.has(slot)) play.endOne(slot)
    }
  },
  "a program with threads counts its own waiters"(play, equal) {
    play.start(ONE)
    const [calls, caller] = play.workers.by(ONE)
    const memory = play.workers.giveMemory(ONE, MEMORY_PAGES)
    const { words } = play.workers
    const counted = (): string =>
      [play.workers.of(ONE, P.Waiters), rowAt(words, memory).words[GroupRow.Waiters]].join()
    equal("waits", calls.enter_wait(caller, WORD), 0)
    equal("its own count, and that of a group", counted(), "1,0")
    equal("wakes", calls.wake_at(caller, WORD, 1), 1)
    equal("goes on", calls.leave_wait(caller), WaitResult.Woken)
    equal("nobody waits", counted(), "0,0")
  },
  "the turns of waiting begin again"(play, equal) {
    group(play, ONE, TWO, FAR)
    const { words } = play.workers
    words[rowWord(words, play.books.memoryOf.get(ONE)!, GroupRow.Turns)] = -2
    play.waits(FAR, WORD)
    play.waits(TWO, WORD)
    equal("one of two", play.wakes(ONE, WORD, 1), 1)
    equal("the first", play.books.waits.get(FAR)!.isWoken, true)
  },
  "a row whose numbers are used up"(play, equal) {
    group(play, ONE)
    const { words } = play.workers
    const free = rowsOf(words).find(({ kind }) => kind === GroupRowKind.Free)!.row
    words[rowWord(words, free, GroupRow.Times)] = MOST_TIMES
    const last = play.create(ONE, 8)
    equal("its last handle", last, ((MOST_TIMES << 14) | free) >>> 0)
    play.detach(ONE, last)
    equal("the row", rowAt(words, free).kind, GroupRowKind.Retired)
    equal("nobody gets it", (play.create(ONE, 8) & 0x3fff) === free, false)
  },
  "the count of losses begins again"(play, equal) {
    group(play, ONE, TWO, THREE)
    play.losses = MOST_LOSSES - 1
    const old = play.create(THREE, 8)
    play.over(ONE)
    equal("the last number", play.workers.of(ONE, MemberField.LostAt), MOST_LOSSES)
    const between = play.create(THREE, 8)
    play.over(TWO)
    equal("the first of the new ones", play.workers.of(TWO, MemberField.LostAt), 2)
    equal("the one before", play.workers.of(ONE, MemberField.LostAt), 1)
    const later = play.create(THREE, 8)
    for (const area of [old, between, later]) play.detach(THREE, area)
    equal("kept", kept(play), 2)
  },
  "how much of a memory there can be"(play, equal) {
    play.start(ONE)
    const [calls, caller] = play.workers.by(ONE)
    const memory = play.workers.giveMemory(ONE, 65536)
    calls.open_group(caller)
    play.books.enter(ONE, memory)
    equal("nearly all", calls.place_pages(caller, 1, 65535), KIB)
    play.books.runners.set(ONE, 1)
    equal("no more", calls.grow_pages(caller, 1), -NOMEM)
    equal("its length", rowAt(play.workers.words, MAX_MEMORIES).bytes, 65535 * 65536)
    equal("the end", play.workers.words[memoryWord(memory, M.Maximum)], 65536)
  },
}
/** Answers what is wrong. */
export function fixedCases(code: WebAssembly.Module): string[] {
  return Object.entries(CASES).flatMap(([name, act]) => {
    const play = new Play(new Workers(code))
    const wrong: string[] = []
    const equal: Equal = (what, got, want) => {
      if (got !== want) wrong.push(`${what}: ${String(got)} instead of ${String(want)}`)
    }
    try {
      act(play, equal, code)
      play.endAll()
    } catch (error) {
      wrong.push(`it can't go on: ${String(error)}`)
    }
    return wrong.concat(play.wrong).map((line) => `${name}: ${line}`)
  })
}
