/** Many calls in any order, each compared with the books of `Play`. Now and then a program or a Worker ends without a warning. */
import {
  GROUP_ROW_BITS,
  GroupRow,
  GroupsHead,
  MOST_LOSSES,
  MOST_TIMES,
  UNIT_BYTES,
} from "../../../../kernel/core/memory-groups.ts"
import { MAX_MEMORIES } from "../../../../kernel/tables/layout.ts"
import { Play } from "./play.ts"
import { PROCESSES, rowWord, slots } from "./table.ts"
import { BOTH, ROWS, Workers } from "./workers.ts"

/** A small generator of numbers, so that a seed always gives the same run. */
function numbersFrom(seed: number): (below: number) => number {
  let state = seed * 0x9e37_79b9 + 1
  return (below) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b_3c6d)
    state = Math.imul(state ^ (state >>> 12), 0x297a_2d39)
    state ^= state >>> 15
    return (state >>> 0) % below
  }
}
const LARGEST_AREA = 40 * 65536
const LARGEST_PAGES = 40
/** Few, so that several wait for the same. */
const WORDS_TO_WAIT_FOR = [64, 128, 192] as const
/** In half of the runs all members of a group may have so many pages together, and up to twice as many. */
const FEWEST_MEMBER_PAGES = 50
/** Near the last numbers, so that rows are used up and losses begin again. */
const FEW_LEFT = 6

type Act = (play: Play, slot: number, any: (below: number) => number) => unknown
/** One of the handles that there are, or were. */
function handle({ books }: Play, any: (below: number) => number): number {
  const known = Array.from(books.areas.keys()).concat(Array.from(books.publications.keys()))
  const one = known[any(known.length || 1)]
  return one === undefined || any(20) === 0 ? any(3 << GROUP_ROW_BITS) : one
}
const token = (play: Play, any: (below: number) => number): number => {
  const known = Array.from(play.books.publications.keys())
  return known[any(known.length || 1)] ?? handle(play, any)
}
/** In some row, or in this one. A child of a member shares its memory. */
function start(play: Play, slot: number, any: (below: number) => number): void {
  const { books, workers } = play
  const wanted = any(2) === 0 ? slot : undefined
  if (books.lives.size === PROCESSES || BOTH.every((worker) => workers.isDead(worker))) return
  if (wanted !== undefined && books.lives.has(wanted)) return
  const parents = slots.filter((one) => play.canCall(one) && books.isMember(one))
  if (parents.length > 0 && any(5) > 0) return void play.join(parents[any(parents.length)]!, wanted)
  begin(play, play.start(wanted))
}
function begin(play: Play, slot: number): void {
  if (!play.books.memoryOf.has(slot)) play.begin(slot)
}
function settle(play: Play, slot: number, any: (below: number) => number): void {
  if (play.books.isMember(slot) && !play.books.runners.has(slot)) play.settle(slot, 1 + any(20))
}
function leave(play: Play, slot: number): void {
  if (play.books.isMember(slot) && !play.books.runners.has(slot)) play.leaves(slot)
}
const wordFor = (any: (below: number) => number): number =>
  WORDS_TO_WAIT_FOR[any(WORDS_TO_WAIT_FOR.length)]!
function waits(play: Play, slot: number, any: (below: number) => number): void {
  if (play.books.isMember(slot) && !play.books.waits.has(slot)) play.waits(slot, wordFor(any))
}
/** One that was woken, and seldom one that wasn't. */
function goesOn(play: Play, slot: number, any: (below: number) => number): void {
  const wait = play.books.waits.get(slot)
  if (!wait || !isServed(play, slot)) return
  if (!wait.isWoken && any(6) !== 0) return
  play.goesOn(slot)
  if (any(20) === 0) waits(play, slot, any)
}
/** What programs do that can make a call. */
const CALLS: readonly (readonly [number, Act])[] = [
  [3, begin],
  [6, settle],
  [1, leave],
  [4, (play, slot, any) => play.grow(slot, 1 + any(LARGEST_PAGES))],
  [
    8,
    (play, slot, any) =>
      play.create(
        slot,
        1 + any(any(2) === 0 ? 300 : LARGEST_AREA),
        (UNIT_BYTES >> any(7)) << any(8),
      ),
  ],
  [6, (play, slot, any) => play.attach(slot, handle(play, any))],
  [10, (play, slot, any) => play.detach(slot, handle(play, any))],
  [3, (play, slot, any) => play.pin(slot, handle(play, any))],
  [4, (play, slot, any) => play.unpin(slot, handle(play, any))],
  [5, (play, slot, any) => play.publish(slot, handle(play, any), 1 + any(2), any(9))],
  [5, (play, slot, any) => play.open(slot, token(play, any), 1 + any(2))],
  [5, (play, slot, any) => play.withdraw(slot, token(play, any))],
  [6, waits],
  [
    8,
    (play, slot, any) =>
      play.books.isMember(slot) &&
      play.wakes(slot, wordFor(any), any(2) === 0 ? 1 + any(2) : undefined),
  ],
  [1, (play, slot) => play.over(slot)],
  [1, (play, slot, any) => play.asksForNext(slot, BOTH[any(2)])],
]
/** Whether its Worker is there, so that it can end its program. */
function isServed({ books, workers }: Play, slot: number): boolean {
  const life = books.lives.get(slot)
  return life !== undefined && !life.isOver && !workers.isDead(life.worker)
}
function leaves(play: Play, slot: number): void {
  if (isServed(play, slot) && play.books.lives.get(slot)!.next !== undefined) play.over(slot)
}
function kill(play: Play, slot: number): void {
  const life = play.books.lives.get(slot)
  const isWaiting = life?.isOver === true && life.next !== undefined
  if (isWaiting || isServed(play, slot)) play.kill(slot)
}
/** Seldom that of a program that isn't over. */
function runnerGone(play: Play, slot: number, any: (below: number) => number): void {
  const { runners, lives } = play.books
  if (!runners.has(slot)) return
  if (lives.get(slot)!.isOver || any(8) === 0) play.runnerGone(slot)
}
function endWorker(play: Play, _: number, any: (below: number) => number): void {
  const worker = BOTH[any(2)]!
  if (play.workers.isDead(worker) || any(6) === 0) return play.bury(worker)
  if (any(4) === 0) play.condemn(worker)
}
/** And what happens to them. */
const EVENTS: readonly (readonly [number, Act])[] = [
  [6, start],
  [4, leaves],
  [1, kill],
  [5, runnerGone],
  [20, goesOn],
  [1, endWorker],
]
const whenItCan =
  (act: Act): Act =>
  (play, slot, any) =>
    play.canCall(slot) && act(play, slot, any)
const DECK = CALLS.map(([times, act]) => [times, whenItCan(act)] as const)
  .concat(EVENTS)
  .flatMap(([times, act]) => Array.from({ length: times }, () => act))

export function randomRun(
  code: WebAssembly.Module,
  seed: number,
  steps: number,
): readonly string[] {
  const any = numbersFrom(seed)
  const play = new Play(new Workers(code))
  const { words } = play.workers
  if (any(2) === 0) words[GroupsHead.Losses] = MOST_LOSSES - any(FEW_LEFT)
  if (any(2) === 0)
    words[GroupsHead.MostMemberPages] = FEWEST_MEMBER_PAGES + any(FEWEST_MEMBER_PAGES)
  for (let row = MAX_MEMORIES; row < ROWS; row++)
    if (any(3) === 0) words[rowWord(words, row, GroupRow.Times)] = MOST_TIMES - any(FEW_LEFT)
  for (let step = 0; step < steps && play.wrong.length === 0; step++)
    DECK[any(DECK.length)]!(play, any(PROCESSES), any)
  if (play.wrong.length === 0) play.endAll()
  return play.wrong.map((line) => `seed ${seed}: ${line}`)
}
