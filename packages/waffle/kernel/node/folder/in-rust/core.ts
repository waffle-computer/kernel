/** What the folder asks of the core in Rust. That has written down what a call in the folder is about, in the area of this Worker. */
import { byteString, writeByteString } from "../../../abi/guest.ts"
import { ELOOP, ENAMETOOLONG, FT_DIR, FT_FILE } from "../../../abi/wire.ts"
import type { RustCore } from "../../../core.ts"
import { AREA, LEFT, OUTSIDE_FACTS } from "../../../core/area.ts"
import { Answer, GoesOn } from "../../../core/shared-numbers.ts"
import { areaOf } from "../../../core/tables.ts"
import {
  Arrived,
  type Core,
  type Held,
  MOST_LINKS,
  type Reserved,
  type Wanted,
  type Where,
} from "../core.ts"
import type { Left } from "../paths.ts"

type Place = Pick<Where, "slot" | "directory">

const NO_DIRECTORY = 0
/** What the core says of a file that is in the folder, when it is asked whether it is. */
const IS_THERE = 1
/** The bridge counts only the calls that the kernel makes, so that a program doesn't keep others waiting. */
const ONE_CALL = 1
const AT = { FIRST: 0, SECOND: 1 } as const
/** The place for the first path of a call, and for the second one or what is left of a single one. */
const PATHS = [AREA.STAGE, AREA.STAGE + AREA.PATH_ROOM] as const

/** A path of a call, by where the core has written down what is left of it, and where it takes how it goes on. */
interface Side {
  readonly record: number
  readonly rest: number
  readonly onward: number
  /** What the bridge hears when this path goes on. */
  readonly goesOn: number
}
const FIRST_GOES_ON = GoesOn.ANEW | GoesOn.FIRST_PATH
export const SINGLE: Side = {
  record: AT.FIRST,
  rest: PATHS[AT.SECOND],
  onward: PATHS[AT.FIRST],
  goesOn: FIRST_GOES_ON,
}
/** Of a call with two paths. */
export const FIRST: Side = { ...SINGLE, rest: AREA.ASIDE }
export const SECOND: Side = {
  record: AT.SECOND,
  rest: PATHS[AT.SECOND],
  onward: AREA.ASIDE,
  goesOn: GoesOn.ANEW | GoesOn.SECOND_PATH,
}
/** How a path goes on that has left the folder. */
interface Onward {
  readonly directory: number
  readonly passed: number
  readonly rest: string
  readonly place: number
}
/** An open file of the folder, for a call on it. */
export interface HeldBy {
  readonly held: Held
  readonly where: Where
}

export class CoreInRust implements Core {
  private readonly area: Uint8Array
  private readonly records: readonly Int32Array[]
  private readonly facts: Int32Array
  private readonly longs: DataView
  /** By the record of the path. */
  private readonly onward = new Map<number, Onward>()

  constructor(private readonly core: RustCore) {
    const { around, modules, worker } = core
    const area = areaOf(modules, around.at, worker)
    const words = (at: number, count: number): Int32Array =>
      new Int32Array(area.buffer, area.byteOffset + at, count)
    this.area = area
    this.records = [AREA.LEFT, AREA.LEFT + AREA.LEFT_BYTES].map((at) => words(at, LEFT.WORDS))
    this.facts = words(AREA.OUTSIDE, OUTSIDE_FACTS.WORDS)
    this.longs = new DataView(area.buffer, area.byteOffset + AREA.STAGE, AREA.STAGE_BYTES)
  }

  follow<Result>(slot: number, ask: () => Result | number): Result | Arrived | number {
    const result = ask()
    return result === Answer.OUTSIDE ? this.arrivedAt(slot, SINGLE)! : result
  }
  /** Where a path of the last call has come into the folder. Undefined when it hasn't. */
  arrivedAt(slot: number, side: Side): Arrived | undefined {
    const record = this.records[side.record]!
    const directory = record[LEFT.DIRECTORY]!
    if (directory === NO_DIRECTORY) return undefined
    this.core.spend(ONE_CALL)
    this.core.withoutLock("outside_who", this.core.caller(slot))
    const rest = byteString(this.area, side.rest, record[LEFT.UNREAD]!)
    return new Arrived(this.whereIn(slot, directory), record[LEFT.FROM]!, rest)
  }
  /** Why the second path of a call leads nowhere, or 0. It counts only once the first one is found to be right. */
  get wrongSecond(): number {
    return this.records[AT.SECOND]![LEFT.ERRNO]!
  }
  /** Whether the call only wants to know what the open file is called to which its path has led. */
  get wantsName(): boolean {
    return this.records[AT.FIRST]![LEFT.WANTS_NAME] !== 0
  }
  /** A path has left the folder. Says to the core how it goes on, and answers what the bridge has to hear, or a negative errno. */
  leave({ record, onward: place, goesOn }: Side, { rest, links }: Left): number {
    const said = this.records[record]!
    // To leave the folder counts as much as a link. Otherwise a path could go in and out for ever.
    const passed = said[LEFT.PASSED]! + links + 1
    if (passed > MOST_LINKS) return -ELOOP
    if (rest.length > AREA.LONGEST_PATH) return -ENAMETOOLONG
    this.onward.set(record, { directory: said[LEFT.DIRECTORY]!, passed, rest, place })
    // The last try has written over what was left of the other path, if that has left the folder before. Only the bridge knows whether it
    // has, in this call.
    for (const [at, onward] of this.onward) this.sayOnward(this.records[at]!, onward)
    return goesOn
  }
  private sayOnward(to: Int32Array, { directory, passed, rest, place }: Onward): void {
    writeByteString(rest, this.area, place)
    to[LEFT.DIRECTORY] = directory
    to[LEFT.UNREAD] = rest.length
    to[LEFT.PASSED] = passed
  }
  /** Puts a number of 64 bits where the bridge looks for it. */
  stageLong(at: number, value: bigint): void {
    this.longs.setBigInt64(at, value, true)
  }
  /** What the core has said last about who makes a call. */
  private whereIn(slot: number, directory: number): Where {
    const { facts } = this
    return {
      slot,
      caller: { uid: facts[OUTSIDE_FACTS.UID]!, gid: facts[OUTSIDE_FACTS.GID]! },
      umask: facts[OUTSIDE_FACTS.UMASK]!,
      directory,
      device: facts[OUTSIDE_FACTS.DEVICE]!,
    }
  }

  /** The file at this descriptor, when it is one of the folder. */
  heldAt(slot: number, fd: number): HeldBy | undefined {
    return this.told(slot, this.core.locked("outside_open", this.core.caller(slot), fd))
  }
  /** The directory in which the process works, when it is one of the folder. */
  workingIn(slot: number): HeldBy | undefined {
    return this.told(slot, this.core.locked("outside_cwd", this.core.caller(slot)))
  }
  heldIn(file: number): (Held & Pick<Where, "directory">) | undefined {
    const at = this.told(0, this.core.locked("outside_row", this.core.caller(0), file))
    return at && { ...at.held, directory: at.where.directory }
  }
  private told(slot: number, answer: number): HeldBy | undefined {
    this.core.spend(ONE_CALL)
    if (answer !== IS_THERE) return undefined
    const { facts } = this
    const record = this.records[AT.FIRST]!
    const held = {
      ticket: record[LEFT.FROM]!,
      type: facts[OUTSIDE_FACTS.FILE_TYPE]!,
      flags: facts[OUTSIDE_FACTS.FILE_FLAGS]!,
    }
    return { held, where: this.whereIn(slot, record[LEFT.DIRECTORY]!) }
  }

  pathOf({ slot, directory }: Place): string | number {
    const { core } = this
    const bytes = core.locked("outside_path", core.caller(slot), directory)
    return bytes < 0 ? bytes : byteString(core.stage, 0, bytes)
  }
  reserve(
    { slot, directory }: Place,
    ticket: number,
    { type, flags, closesWithExec }: Wanted,
  ): Reserved | number {
    const { core } = this
    const caller = core.caller(slot)
    const how = [type, flags, Number(closesWithExec)] as const
    const fd = core.locked("outside_reserve", caller, directory, ticket, ...how)
    return fd < 0 ? fd : { fd, file: this.facts[OUTSIDE_FACTS.FILE_ROW]! }
  }
  opened(slot: number, file: number, ticket: number, number: number): void {
    this.core.locked("outside_opened", this.core.caller(slot), file, ticket, number)
  }
  takeBack(slot: number, fd: number, ticket: number): void {
    this.core.locked("outside_take_back", this.core.caller(slot), fd, ticket)
  }
  workIn({ slot, directory }: Place, ticket: number): number {
    const { core } = this
    const answer = core.locked("outside_work_in", core.caller(slot), directory, ticket, FT_DIR)
    // Nobody may have a name any more for the directory that the process has left.
    core.reap()
    return answer
  }
  keep({ slot, directory }: Place, ticket: number): number {
    const { core } = this
    core.releaseFiles(slot)
    return core.locked("outside_keep", core.caller(slot), directory, ticket, FT_FILE)
  }
  /** `fcntl(F_SETFL)`, once the folder has done its part. */
  setFlags(slot: number, fd: number, { ticket }: Held, flags: number): number {
    return this.core.locked("outside_set_flags", this.core.caller(slot), fd, ticket, flags)
  }
}
