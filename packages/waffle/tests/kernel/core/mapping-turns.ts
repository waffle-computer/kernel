/** LAB_CORE=rust or rust-checked, with LAB_CORE_MODULES from build-kernel.ts. */
import { deepStrictEqual as same, strictEqual as equal, ok } from "node:assert"
import { ENOTSUP } from "../../../kernel/abi/wire.ts"
import { MAX_MEMORY_MAPS, MemoryMap as MapRow, MemoryPart } from "../../../kernel/core/regions.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { CORE_FILE } from "../../../kernel/core/source.ts"
import { Errno, Head, M, P, PAGE_OWNER } from "../core.ts"
import { buildOf, Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { recoveryCases } from "./mapping-recovery.ts"
import {
  actor,
  BIG,
  busy,
  Busy,
  copy,
  COPY,
  FILE,
  fixture,
  Flags,
  HOME,
  INITIAL,
  known,
  LAST_PAGE,
  mapBase,
  OTHER,
  OWNER,
  PAGE,
  part,
  PART,
  RECIPIENTS,
  rights,
  startSibling,
  State,
  Turn,
} from "./mapping-table.ts"
import { FIRST, SECOND } from "./memory-groups/workers.ts"
import { watch } from "./version.ts"

const core = coreNamed(process.env.LAB_CORE)
if (core === Core.TYPESCRIPT) throw new Error("mapping turns require a Rust core")
const code = await WebAssembly.compile(await buildOf(core, coreFile)(CORE_FILE))

function overlap(): void {
  const { workers, words, memory, base, calls, caller, turn } = fixture(code)
  const sibling = startSibling(workers, memory)
  const notes = 0x80010000
  equal(turn(Turn.Start, notes), INITIAL)
  equal(words[base + M.Notes]! >>> 0, notes)
  equal(turn(Turn.In), INITIAL)
  equal(sibling.turn(Turn.In), INITIAL)
  equal(words[base + M.In], 2)
  equal(turn(Turn.Out, INITIAL), INITIAL)
  equal(turn(Turn.Since), INITIAL)
  equal(words[base + M.Turn], INITIAL + 1)
  equal(turn(Turn.In), INITIAL + 1)
  equal(words[base + M.InNext], 1)
  equal(turn(Turn.Since), INITIAL)
  equal(sibling.turn(Turn.Out, INITIAL), INITIAL + 1)
  equal(turn(Turn.Since), INITIAL + 1)
  equal(words[base + M.Turn], INITIAL + 2)
  equal(calls.mapping_turn(caller, Turn.Out, INITIAL - 1), -Errno.INVAL)
  equal(words[base + M.InNext], 1)
  equal(turn(Turn.Out, INITIAL + 1), INITIAL + 2)
  equal(words[base + M.InNext], 0)
  equal(turn(Turn.Since), INITIAL + 3)
  equal(calls.mapping_turn(caller, Turn.Out, INITIAL + 3), -Errno.INVAL)
  equal(calls.mapping_turn(caller, 99, 0), -Errno.INVAL)
}

function wraps(): void {
  const { words, base, turn, calls, caller } = fixture(code)
  const last = 0xffffffff
  words[base + M.Turn] = last
  equal(turn(Turn.In), last)
  equal(turn(Turn.Since), last)
  equal(words[base + M.Turn], 0)
  equal(turn(Turn.Out, last), 0)
  equal(turn(Turn.Start), 0)
  equal(turn(Turn.In), 0)
  equal(turn(Turn.Since), 0)
  equal(turn(Turn.Out, 0), 1)
  equal(turn(Turn.Since), 2)
  equal(calls.mapping_find(caller, LAST_PAGE, 4), COPY)
}

function copies(): void {
  const { workers, words, memory, base, calls, caller, stage } = fixture(code)
  const first = 3
  const empty = mapBase(first)
  words[base + M.Maps] = first
  words[empty + MapRow.Part] = PART
  words[empty + MapRow.Address] = PAGE * 4
  words[empty + MapRow.Memory] = memory + 1
  words[empty + MapRow.NextOfMemory] = COPY
  words[empty + MapRow.Flags] = Flags.Changing | Flags.Last
  equal(calls.mapping_find(caller, PAGE * 4, 4), 0)
  equal(calls.mapping_copy(caller, 0), first)
  equal(stage(1), BigInt(PAGE * 4))
  equal(stage(4), BigInt(Flags.Changing | Flags.Last))
  equal(calls.mapping_copy(caller, first), COPY)
  equal(calls.mapping_copy(caller, COPY), 0)
  equal(calls.mapping_next(caller, 0), COPY)
  const snapshot = [
    BigInt(PART),
    BigInt(LAST_PAGE),
    BigInt(PAGE),
    BigInt(PAGE),
    BigInt(rights),
    BIG - 1n,
    1n,
    BIG,
  ]
  same(
    Array.from({ length: snapshot.length }, (_, i) => stage(i)),
    snapshot,
  )
  equal(calls.mapping_next(caller, COPY), 0)
  equal(calls.mapping_find(caller, LAST_PAGE - 4, 4), 0)
  equal(calls.mapping_find(caller, 0xffffffff, 2), 0)
  equal(calls.mapping_find(caller, 0xfffffff8, 8), COPY)
  same(
    Array.from({ length: snapshot.length }, (_, i) => stage(i)),
    snapshot,
  )
  equal(calls.mapping_find(caller, LAST_PAGE, 0), 0)
  equal(calls.mapping_next(caller, MAX_MEMORY_MAPS + COPY), -Errno.INVAL)
  words[empty + MapRow.Memory] = memory + 2
  equal(calls.mapping_next(caller, first), -Errno.AGAIN)
  words[copy + MapRow.Part] = 0
  equal(calls.mapping_copy(caller, COPY), -Errno.AGAIN)
  workers.put(HOME, P.Memory, -COPY)
  equal(calls.mapping_next(caller, 0), -ENOTSUP)
}

function contention(): void {
  const { workers, words, calls, caller } = fixture(code)
  const peer = actor(workers, OTHER, SECOND)
  const page = actor(workers, 0, PAGE_OWNER)
  const take = () => calls.mapping_busy(caller, PART, Busy.Take)
  equal(calls.mapping_busy(caller, 0, Busy.Take), -Errno.INVAL)
  equal(calls.mapping_busy(caller, FILE, Busy.Take), -Errno.AGAIN)
  equal(take(), 0)
  equal(words[busy], OWNER)
  equal(peer.calls.mapping_busy(peer.caller, PART, Busy.Take), OWNER)
  equal(peer.calls.mapping_busy(peer.caller, PART, Busy.Release), -Errno.PERM)
  equal(peer.calls.mapping_busy(peer.caller, PART, Busy.Check), -Errno.PERM)
  equal(calls.mapping_busy(caller, PART, Busy.Check), 0)
  equal(words[busy], OWNER)
  words[part + MemoryPart.State] = State.Leaving
  equal(calls.mapping_busy(caller, PART, Busy.Release), 0)
  equal(words[busy], 0)
  equal(take(), -Errno.AGAIN)
  words[part + MemoryPart.State] = State.Ready
  words[known] = 0
  equal(take(), -Errno.AGAIN)
  equal(words[busy], 0)
  equal(page.calls.mapping_busy(page.caller, PART, Busy.Take), 0)
  equal(words[busy], PAGE_OWNER + 1)
  equal(page.calls.mapping_busy(page.caller, PART, Busy.Release), 0)
  words[known] = RECIPIENTS
  const lock = workers.at.base + Head.LOCK
  words[lock] = SECOND + 1
  equal(take(), Answer.BUSY)
  equal(words[busy], 0)
  words[lock] = 0
  equal(take(), 0)
  words[lock] = SECOND + 1
  equal(calls.mapping_busy(caller, FILE, Busy.Release), -Errno.PERM)
  equal(calls.mapping_busy(caller, PART, Busy.Release), 0)
  equal(words[busy], 0)
  equal(calls.mapping_busy(caller, PART, Busy.Release), -Errno.PERM)
  equal(words[lock], SECOND + 1)
  words[lock] = 0
}

function exchange(): void {
  const { words, longs, base, workers, calls, caller, turn } = fixture(code)
  const seen = (copy + MapRow.Seen) / 2
  const brings = (part + MemoryPart.Brings) / 2
  const brought = copy + MapRow.Brought
  const publish = (stamp: bigint, since: number, advance: boolean) =>
    calls.mapping_exchange(caller, COPY, stamp, since, Number(advance))
  equal(publish(BIG, INITIAL, true), -Errno.PERM)
  equal(calls.mapping_busy(caller, PART, Busy.Take), 0)
  equal(publish(BIG - 1n, INITIAL, true), -Errno.AGAIN)
  words[copy + MapRow.Flags] = Flags.Changing
  equal(publish(BIG, INITIAL, true), -Errno.AGAIN)
  equal(longs[seen], BIG - 1n)
  equal(words[brought], INITIAL - 1)
  words[copy + MapRow.Flags] = rights | Flags.Changing
  const since = turn(Turn.Since)
  equal(publish(BIG, since + 1, true), -Errno.INVAL)
  equal(longs[seen], BIG - 1n)
  equal(publish(BIG, since, true), 0)
  equal(longs[seen], BIG)
  equal(words[brought], since)
  longs[brings] = BIG + 1n
  equal(publish(BIG + 1n, 99, false), 0)
  equal(longs[seen], BIG + 1n)
  equal(words[brought], since)
  // A sibling that has since left could still have overwritten a newer note.
  workers.put(HOME, P.LastThread, 2)
  words[base + M.Turn] = -1
  equal(publish(BIG + 1n, turn(Turn.Since), true), 0)
  equal(words[brought], -1)
  equal(calls.mapping_busy(caller, PART, Busy.Release), 0)
}

/** Force a turn change between the increment and the confirming load.
 * The retry must not leave the thread in both turns. */
function entering(): void {
  const pause: { action?: () => void } = {}
  watch.stores = () => () => pause.action?.()
  try {
    const { base, words, calls, caller, turn } = fixture(code)
    pause.action = () => {
      if (words[base + M.In] !== 1) return
      delete pause.action
      Atomics.add(words, base + M.Turn, 1)
    }
    equal(calls.mapping_turn(caller, Turn.In, 0), Answer.BUSY)
    equal(words[base + M.In], 0)
    equal(turn(Turn.In), INITIAL + 1)
    equal(words[base + M.InNext], 1)
  } finally {
    delete watch.stores
  }
}

/** A stop between Brought and Seen must not expose half a new cursor. Brought moves on, or stays because it is newer already. */
function undoPublication(before: number): number {
  const { workers, words, longs, calls, caller } = fixture(code)
  equal(calls.mapping_busy(caller, PART, Busy.Take), 0)
  const seen = (copy + MapRow.Seen) / 2
  const brought = copy + MapRow.Brought
  const publish = () => equal(calls.mapping_exchange(caller, COPY, BIG, INITIAL, 1), 0)
  let cuts = 0
  let half = false
  for (; cuts < 500; cuts++) {
    words[brought] = before
    longs[seen] = BIG - 1n
    const stopped = workers.stopAt(cuts, publish)
    if (!stopped) break
    half ||= words[brought] === INITIAL && longs[seen] === BIG - 1n
    workers.repair(FIRST)
    const committed = longs[seen] === BIG
    equal(words[brought], committed ? INITIAL : before)
    equal(longs[seen], committed ? BIG : BIG - 1n)
  }
  ok(half && cuts < 500)
  equal(longs[seen], BIG)
  equal(words[brought], INITIAL)
  return cuts
}

const cases = [overlap, wraps, copies, contention, exchange]
if (core === Core.CHECKED) cases.push(entering)
for (const check of cases) check()
const recovered = await recoveryCases(code, core === Core.CHECKED)
const cuts = core === Core.CHECKED ? undoPublication(INITIAL - 1) + undoPublication(INITIAL) : 0
console.log(
  `ok: ${cases.length} turn and Busy cases, ${recovered} recovery cases, ${cuts} cut points`,
)
