/** Many calls in any order, each compared with the books of `Play`. Now and then a Worker is lost in the middle of one. */
import {
  GROUP_ROW_BITS,
  GroupRow,
  GroupsHead,
  MOST_LOSSES,
  MOST_TIMES,
  UNIT_BYTES,
} from "../../../../kernel/core/memory-groups.ts"
import { MAX_MEMORIES } from "../../core.ts"
import { Play } from "./play.ts"
import { PROCESSES, rowWord } from "./table.ts"
import { ROWS, Workers } from "./workers.ts"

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
function start(play: Play, slot: number, any: (below: number) => number): void {
  if (play.books.memoryOf.has(slot)) return
  const others = Array.from(play.books.memoryOf.keys()).filter((one) => play.books.isMember(one))
  if (others.length === 0 || any(6) === 0) return void play.begin(slot)
  play.join(others[any(others.length)]!, slot)
}
function settle(play: Play, slot: number, any: (below: number) => number): void {
  if (play.books.isMember(slot) && !play.books.runners.has(slot)) play.settle(slot, 1 + any(20))
}
const ACTS: readonly (readonly [number, Act])[] = [
  [6, start],
  [6, settle],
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
  [1, (play, slot) => play.books.isMember(slot) && play.holdRow(slot)],
  [2, (play, slot, any) => play.books.memoryOf.has(slot) && play.over(slot, any(PROCESSES))],
  [4, (play, slot, any) => play.books.isLost(slot) && play.runnerGone(slot, any(PROCESSES))],
  [4, (play, slot, any) => play.books.isLost(slot) && play.holderGone(slot, any(PROCESSES))],
]
const DECK = ACTS.flatMap(([times, act]) => Array.from({ length: times }, () => act))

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
  if (play.wrong.length === 0) play.endAll(0)
  return play.wrong.map((line) => `seed ${seed}: ${line}`)
}
