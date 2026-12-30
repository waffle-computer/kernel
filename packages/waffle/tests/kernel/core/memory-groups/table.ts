/** What the table of memory groups says, and what is always true for it. The rules know nothing of how a call works. */
import {
  GROUP_KIND_BITS,
  GROUP_ROW_BITS,
  GroupRow,
  GroupRowKind,
  GroupsHead,
  MemberField,
  MOST_LOSSES,
  MOST_TIMES,
  PAGE_BYTES,
  Pinned,
  UNIT_BYTES,
} from "../../../../kernel/core/memory-groups.ts"
import {
  Futex,
  Left,
  MemoryState,
  M,
  MAX_MEMORIES,
  MEMORY_BASE,
  P,
  PROC_BASE,
  ProcState,
  WORD_BYTES,
} from "../../../../kernel/tables/layout.ts"

const Kind = GroupRowKind
export interface Row {
  readonly row: number
  readonly kind: GroupRowKind
  readonly memory: number
  readonly handle: number
  readonly times: number
  readonly next: number
  /** In bytes, like the length. */
  readonly at: number
  readonly bytes: number
  readonly made: number
  readonly owner: number
  readonly last: number
  readonly words: readonly number[]
}
export interface Member {
  readonly slot: number
  /** The number of its memory, or -1. */
  readonly memory: number
  readonly lostAt: number
  readonly runner: number
  readonly hasWriter: boolean
  readonly isWaiting: boolean
}
const NONE = -1
/** So many of the processes take part in these tests. */
export const PROCESSES = 8
const PARTS: ReadonlySet<GroupRowKind> = new Set([Kind.Pages, Kind.Area, Kind.Kept])
const USES: ReadonlySet<GroupRowKind> = new Set([Kind.Hold, Kind.Publication])
/** So many rows for processes there are. */
export const PROCESS_ROWS = 32
export const slots: readonly number[] = Array.from({ length: PROCESSES }, (_, slot) => slot)
/** The page's agent, which starts them, has the row behind them. */
export const HOST = slots.length
const allSlots: readonly number[] = Array.from({ length: PROCESS_ROWS }, (_, slot) => slot)
export const processWord = (slot: number, field: P | MemberField): number =>
  PROC_BASE + slot * P.WORDS + field
export const memoryWord = (memory: number, field: M): number =>
  MEMORY_BASE + memory * M.WORDS + field
export const rowWord = (words: Int32Array, row: number, field: GroupRow): number =>
  words[GroupsHead.GroupRows]! / WORD_BYTES + row * GroupRow.WORDS + field

export function rowAt(all: Int32Array, row: number): Row {
  const first = rowWord(all, row, 0)
  const words = Array.from(all.subarray(first, first + GroupRow.WORDS))
  const usedFor = words[GroupRow.UsedFor]!
  const times = words[GroupRow.Times]!
  return {
    row,
    words,
    times,
    kind: usedFor & ((1 << GROUP_KIND_BITS) - 1),
    memory: usedFor >> GROUP_KIND_BITS,
    handle: ((times << GROUP_ROW_BITS) | row) >>> 0,
    next: words[GroupRow.Next]! - 1,
    at: words[GroupRow.Place]! * UNIT_BYTES,
    bytes: words[GroupRow.Length]! >>> 0,
    made: words[GroupRow.Made]!,
    owner: words[GroupRow.Owner]! - 1,
    last: words[GroupRow.Pins]!,
  }
}
export const rowsOf = (words: Int32Array): Row[] =>
  Array.from({ length: words[GroupsHead.GroupRowCount]! }, (_, row) => rowAt(words, row))
export function memberAt(words: Int32Array, slot: number): Member {
  const of = (field: P | MemberField): number => words[processWord(slot, field)]!
  return {
    slot,
    memory: of(P.Memory) - 1,
    lostAt: of(MemberField.LostAt),
    runner: of(MemberField.Runner),
    hasWriter: of(P.HeldBy) !== 0 || of(MemberField.Runner) !== 0,
    isWaiting: of(P.Futex) === Futex.Waiting,
  }
}
/** Whether a new process can have this row. */
export const isRowFree = (words: Int32Array, slot: number): boolean =>
  words[processWord(slot, P.State)] === ProcState.Free && !memberAt(words, slot).hasWriter
/** Where a part ends for the next one, which begins at a whole unit. */
export const endOf = ({ at, bytes }: Pick<Row, "at" | "bytes">): number =>
  at + Math.ceil(bytes / UNIT_BYTES) * UNIT_BYTES
export const limitOf = (words: Int32Array, memory: number): number =>
  words[memoryWord(memory, M.Maximum)]! * PAGE_BYTES
/** The parts of a memory as the list has them, and what is wrong with that. */
export function partsOf(words: Int32Array, memory: number): { parts: Row[]; wrong: string[] } {
  const parts: Row[] = [rowAt(words, memory)]
  const wrong: string[] = []
  for (let last = parts[0]!; last.next !== NONE; last = parts.at(-1)!) {
    const next = rowAt(words, last.next)
    if (parts.some(({ row }) => row === next.row))
      return { parts, wrong: [`the parts of memory ${memory} go in a circle`] }
    if (!PARTS.has(next.kind) || next.memory !== memory)
      return { parts, wrong: [`the parts of memory ${memory} lead to row ${next.row}`] }
    if (next.at < endOf(last) || next.bytes < 1 || endOf(next) > limitOf(words, memory))
      wrong.push(`part ${next.row} has ${next.bytes} bytes at ${next.at}, behind ${endOf(last)}`)
    parts.push(next)
  }
  return { parts, wrong }
}

function brokenHead(words: Int32Array, rows: readonly Row[]): string[] {
  const wrong: string[] = []
  const [high, losses] = [words[GroupsHead.GroupRowHigh]!, words[GroupsHead.Losses]!]
  if (losses > MOST_LOSSES || losses < 0) wrong.push(`there were ${losses} losses`)
  for (const { row, kind, memory, times, made } of rows) {
    if (row < MAX_MEMORIES !== (kind === Kind.Memory)) wrong.push(`row ${row} is ${Kind[kind]}`)
    if (kind === Kind.Memory && memory !== row) wrong.push(`row ${row} is for memory ${memory}`)
    if (row >= high && kind !== Kind.Free)
      wrong.push(`row ${row} is ${Kind[kind]}, and ${high} were used`)
    if (times > MOST_TIMES || times < 0) wrong.push(`row ${row} came back ${times} times`)
    if (PARTS.has(kind) && made > losses)
      wrong.push(`part ${row} was made after ${made} losses of ${losses}`)
  }
  return wrong
}
interface Group {
  readonly memory: number
  readonly rows: readonly Row[]
  readonly living: readonly Member[]
  /** Who is over, and may still write there. */
  readonly lost: readonly Member[]
  /** Those whose Worker was lost in the middle of a call. They are about to end, and until then something may be left over. */
  readonly ending: ReadonlySet<number>
}
function wrongWith(one: Row, { rows, living, lost, ending }: Group): string | undefined {
  const { row, kind, owner, made, last } = one
  const isLiving = living.some(({ slot }) => slot === owner)
  const isEnding = ending.size > 0
  switch (kind) {
    case Kind.Pages:
      if (isLiving || lost.some(({ slot }) => slot === owner)) return undefined
      return `pages ${row} belong to process ${owner}, which has no part in this`
    case Kind.Area: {
      const uses = rows.filter((other) => USES.has(other.kind) && other.next === row).length
      if (uses !== one.words[GroupRow.Uses]) return `area ${row} doesn't have ${uses} uses`
      const isPinned = last === Pinned.Now && living.length > 0
      return uses > 0 || isPinned || isEnding ? undefined : `nobody has area ${row}`
    }
    case Kind.Kept: {
      const isKnown = lost.some(({ lostAt }) => last !== Pinned.Never || made < lostAt)
      return isKnown || isEnding ? undefined : `nobody can know part ${row}, which is kept`
    }
    case Kind.Hold:
    case Kind.Publication:
      return wrongUse(one, rows, isLiving || ending.has(owner), living.length > 0 || isEnding)
    case Kind.Free:
    case Kind.Memory:
    case Kind.Retired:
      return `row ${row} is ${Kind[kind]} in a memory`
  }
}
function wrongUse(
  { row, kind, next, owner, last }: Row,
  rows: readonly Row[],
  hasOwner: boolean,
  hasMembers: boolean,
): string | undefined {
  const what = `${Kind[kind]} ${row} of row ${next} for process ${owner}`
  if (!rows.some((other) => other.row === next && other.kind === Kind.Area))
    return `${what}: no area`
  if (kind === Kind.Publication)
    return hasOwner || (owner === NONE && hasMembers) ? undefined : `${what}: no owner`
  if (!hasOwner || last < 1) return `${what}: held ${last} times`
  const same = rows.filter(
    (other) => other.kind === kind && other.next === next && other.owner === owner,
  )
  return same.length === 1 ? undefined : `${what}: there are ${same.length}`
}
function brokenGroup(words: Int32Array, group: Group): string[] {
  const { memory, rows, living, lost } = group
  const own = rowAt(words, memory)
  const [members, count] = [own.words[GroupRow.Members], own.words[GroupRow.Rows]]
  const { parts, wrong } = partsOf(words, memory)
  if (members !== living.length)
    wrong.push(`memory ${memory} counts ${members} members of ${living.length}`)
  const waiting = living.concat(lost).filter(({ isWaiting }) => isWaiting).length
  if (own.words[GroupRow.Waiters] !== waiting)
    wrong.push(`memory ${memory} counts ${own.words[GroupRow.Waiters]} waiters of ${waiting}`)
  if (count !== rows.length) wrong.push(`memory ${memory} counts ${count} rows of ${rows.length}`)
  const listed = new Set(parts.map(({ row }) => row))
  for (const { row, kind } of rows)
    if (PARTS.has(kind) && !listed.has(row)) wrong.push(`part ${row} is on no list`)
  const isUsed = words[memoryWord(memory, M.State)] === MemoryState.Used
  if (isUsed !== living.length + lost.length > 0)
    wrong.push(`memory ${memory} has ${living.length} and ${lost.length} processes`)
  return wrong.concat(rows.map((row) => wrongWith(row, group) ?? []).flat())
}
/** A process with a memory that is in no group, as any program with threads. */
function isAlone(words: Int32Array, { memory, rows, living, lost }: Group): boolean {
  const members = rowAt(words, memory).words[GroupRow.Members]
  return members === 0 && living.length === 1 && lost.length + rows.length === 0
}
/** A line for all that is wrong. */
export function brokenTable(
  words: Int32Array,
  ending: ReadonlySet<number> = new Set(),
): readonly string[] {
  const rows = rowsOf(words)
  const members = allSlots.map((slot) => memberAt(words, slot))
  const wrong = brokenHead(words, rows)
  for (const slot of allSlots) {
    const isLeft = words[processWord(slot, P.FirstLeft)] === Left.AllThreads
    if (isLeft && !ending.has(slot))
      wrong.push(`process ${slot} has no thread left, and nobody goes on with its end`)
  }
  for (const { slot, memory, lostAt, runner, hasWriter } of members) {
    if (runner !== 0 && memory === NONE) wrong.push(`process ${slot} has a runner and no memory`)
    if (lostAt !== 0 && memory === NONE) wrong.push(`process ${slot} was lost without a memory`)
    if (lostAt !== 0 && !hasWriter && !ending.has(slot))
      wrong.push(`process ${slot} was lost, and nobody can write for it any more`)
  }
  for (let memory = 0; memory < MAX_MEMORIES; memory++) {
    const here = members.filter((member) => member.memory === memory)
    const own = rows.filter((row) => row.memory === memory && row.row >= MAX_MEMORIES)
    const group: Group = {
      memory,
      ending,
      rows: own.filter(isUsed),
      living: here.filter(({ lostAt }) => lostAt === 0),
      lost: here.filter(({ lostAt }) => lostAt !== 0),
    }
    if (!isAlone(words, group)) wrong.push(...brokenGroup(words, group))
  }
  return wrong
}
const isUsed = ({ kind }: Row): boolean => kind !== Kind.Free && kind !== Kind.Retired
