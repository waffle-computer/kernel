/**
 * Memory groups: several processes in one shared memory. The table says which part of a memory belongs to whom, and when others
 * can have it. A page has it only when it asks for groups. It is behind everything else, so the page can choose its length.
 */
import { G, MAX_MEMORIES, P } from "../core-ts/combined/kernel/layout.ts"

const WORD_BYTES = Int32Array.BYTES_PER_ELEMENT
/** Places are counted in these, so that the end of 4 GiB fits into a word too. */
export const UNIT_BYTES = 64
/** Wasm's pages. */
export const PAGE_BYTES = 65536

/** Words of the whole page, beside `G`. */
export enum GroupsHead {
  /** Where the table begins, in bytes, and how many rows it has. Both are 0 on a page without groups. */
  GroupRows = 40,
  GroupRowCount = 41,
  /** So many processes may be in one group. */
  MostMembers = 42,
  /** Where to look first for a free row. It may be wrong. */
  GroupRowHint = 43,
  /** From this row on, none was ever used. */
  GroupRowHigh = 46,
  /** So many pages may all members of a group have for themselves together. Areas don't count. */
  MostMemberPages = 47,
  /** How many members were lost. After `MOST_LOSSES` it begins again, see `renumber` in `members.rs`. */
  Losses = 44,
  /** How many runners there were, so that no two have one number. After 2³² they repeat, when the first is long gone. */
  Runners = 45,
}
/** Words in the row of a process, beside `P`. */
export enum MemberField {
  /** The runner that may still write for it, by its number. `P.HeldBy` says the same of its Worker. */
  Runner = 83,
  /** Which loss of a member its own was, or 0 for one that isn't over. */
  LostAt = 84,
}
export enum GroupRowKind {
  Free = 0,
  /** One of the first rows. It stands for the memory with its number, and for the first part of that, which nobody gets. */
  Memory = 1,
  /** What one member has for itself. */
  Pages = 2,
  /** What members share. */
  Area = 3,
  /** A part that nobody has any more, but that somebody who is over may still write to. */
  Kept = 4,
  /** `Owner` has the area `Area`, `Held` times. */
  Hold = 5,
  /** The area `Area` for whoever knows the number of this row. `Owner` may take it back. */
  Publication = 6,
  /** It was given back as often as its handles can tell apart, so nobody gets it again. */
  Retired = 7,
}
/** A row of the table. Some words mean something else in another kind of row, see `SHARED_GROUP_WORDS`. */
export enum GroupRow {
  /** A `GroupRowKind`, and above that the number of the memory. */
  UsedFor = 0,
  /** How often this row was given back. It is a part of the row's handle, so it stays when the row is free. */
  Times = 1,
  /** The part of the memory that is next behind this one, as a row plus one. */
  Next = 2,
  /** In units of `UNIT_BYTES`. */
  Place = 3,
  /** In bytes. What is over of the last unit belongs to it as well. */
  Length = 4,
  /** How many losses there had been when this was made. */
  Made = 5,
  /** A process, as its row plus one. */
  Owner = 6,
  /** Of an area, a `Pinned`. */
  Pins = 7,

  /** Of a memory: how many of its processes are not over, and how many rows it has beside this one. */
  Members = Owner,
  Rows = Pins,
  /** Of a memory: how many of its processes wait for a word in it, and how many ever began to. This one begins again after 2³². */
  Waiters = Times,
  Turns = Made,
  /** Of an area: how many rows hold or publish it. */
  Uses = Owner,
  /** Of a hold or a publication: which area, as a row plus one. */
  Area = Next,
  Held = Pins,
  /** Of a publication: two numbers of the program that made it. Whoever opens it names the first and gets the second. */
  Topic = Place,
  Meta = Length,

  WORDS = 8,
}
export const SHARED_GROUP_WORDS = [
  ["Times", "Waiters"],
  ["Next", "Area"],
  ["Place", "Topic"],
  ["Length", "Meta"],
  ["Made", "Turns"],
  ["Owner", "Members", "Uses"],
  ["Pins", "Rows", "Held"],
] as const
/** Whether programs may have told each other of an area without the kernel. */
export enum Pinned {
  Never = 0,
  Before = 1,
  Now = 2,
}
export const GROUP_KIND_BITS = 8
/** A handle is the number of a row, and above that how often it was given back. */
export const GROUP_ROW_BITS = 14
export const MOST_GROUP_ROWS = 1 << GROUP_ROW_BITS
export const MOST_TIMES = 2 ** (32 - GROUP_ROW_BITS) - 1
export const MOST_LOSSES = 2 ** 31 - 1
/** Whoever finds no place beside its own begins at a multiple of this, so that what grows by turns stays in few pieces. */
export const STRIDE_BYTES = 4 * 1024 * 1024
if (P.Fds <= MemberField.LostAt || G.Deaths <= GroupsHead.MostMemberPages)
  throw new RangeError("the words of groups are somebody else's")

/** What a page asks for. */
export interface GroupTable {
  /** A power of two, at most `MOST_GROUP_ROWS`. One group may use half of them. */
  readonly rows: number
  readonly members: number
  /**
   * How many of Wasm's pages all members of one group may have for themselves together. The rest of the memory is for areas then.
   * Without it, only the memory's own maximum counts.
   */
  readonly memberPages?: number
}
/** More than any memory has. */
const ALL_PAGES = 65536
/** As many as any page needs. */
export const USUAL_GROUPS: GroupTable = { rows: MOST_GROUP_ROWS, members: 16 }
export const groupTableBytes = ({ rows }: GroupTable): number => rows * GroupRow.WORDS * WORD_BYTES
/** Makes the table in a new memory, from the byte `place` on. */
export function formatGroups(
  words: Int32Array,
  place: number,
  { rows, members, memberPages = ALL_PAGES }: GroupTable,
): void {
  if (rows > MOST_GROUP_ROWS || rows <= MAX_MEMORIES || !Number.isInteger(Math.log2(rows)))
    throw new RangeError(`a table for memory groups can't have ${rows} rows`)
  words[GroupsHead.GroupRows] = place
  words[GroupsHead.GroupRowCount] = rows
  words[GroupsHead.MostMembers] = members
  words[GroupsHead.MostMemberPages] = memberPages
  words[GroupsHead.GroupRowHint] = MAX_MEMORIES
  words[GroupsHead.GroupRowHigh] = MAX_MEMORIES
  for (let memory = 0; memory < MAX_MEMORIES; memory++) {
    const row = place / WORD_BYTES + memory * GroupRow.WORDS
    words[row + GroupRow.UsedFor] = GroupRowKind.Memory | (memory << GROUP_KIND_BITS)
    words[row + GroupRow.Length] = PAGE_BYTES
  }
}
