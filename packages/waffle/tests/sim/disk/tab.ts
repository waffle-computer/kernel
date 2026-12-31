import type { Aims, Target } from "./aims.ts"
import { audit, isWithin, type Shown, timesToTell } from "./audit.ts"
import { DiskCheck, DiskWitness, OrderCheck, TornWitness } from "./checks.ts"
import {
  describeSurvivors,
  Device,
  Stopped,
  type Engine,
  type Fault,
  type IoPoint,
} from "./device.ts"
import type { History } from "./history.ts"
import {
  blocksOf,
  isStillThere,
  type LeftOut,
  leftOutOf,
  pastOn,
  pastWithRejected,
  type Rejected,
} from "./left-out-commit.ts"
import { NOTHING_SURVIVES, Survival, type Medium, type Pick, type Survivors } from "./medium.ts"
import type { Model, Op } from "./model.ts"
import { liveOn } from "./order.ts"
import { Reach } from "./reach.ts"
import { plainFile } from "./plain-file.ts"
import { dateOf, type Span } from "./states.ts"
import type { TurnNote } from "./trace.ts"
import { type World } from "../engine.ts"
import type * as volumeProgram from "./volume-program.ts"
import type { Place } from "./volume-program.ts"
import { Writer } from "./writer.ts"

export type VolumeProgram = typeof volumeProgram
export type Volume = volumeProgram.Volume
export type Past = History<Model>

export const End = {
  /** The tab is gone. The system still has every write. */
  KILL: "kill",
  /** The machine is gone, with whatever was not saved, and every tab. */
  POWER: "power",
  /** The tab saves, closes the file for others, and may come back. */
  HIDE: "hide",
} as const
export type End = (typeof End)[keyof typeof End]

/** What one tab does from when it gets the volume's file until it has it no more. */
export interface Turn {
  /** Which tab. One that is hidden comes back, any other opens the volume. */
  readonly tab: number
  /** How long the log gets before the names go into a new tree. */
  readonly checkpointAt: number
  /** A tab that opens the volume first does what the last one had not saved, but for so many of the oldest requests. */
  readonly repeats: number | null
  /** The clock is wrong by so many milliseconds. */
  readonly ahead: number
  /** Requests, alone or in groups that belong together. */
  readonly ops: readonly (Op | readonly Op[])[]
  /** What a second program does while the first one waits for a page. */
  readonly beside: readonly Op[]
  /** What its programs do while it is hidden after that. */
  readonly hidden: readonly Op[]
  /** A tab that ends hidden can be hidden here already, before all of its requests. */
  readonly hideAt: IoPoint | null
  /** Where it stops. Without one it ends when there is nothing left to do. */
  readonly stop: IoPoint | null
  /** Sectors of the write under way that the system has got when it stops. */
  readonly sectors: number
  /** So many tries to open the file fail before one succeeds. */
  readonly refusals: number
  readonly end: End
  readonly survivors: Survivors
  readonly faults: readonly Fault[]
  /** What else has to come in this turn, or the case has missed what it is about. */
  readonly hits?: readonly Target[]
  /** How many power cuts to try at each flush. */
  readonly probes: number
}

/** What all tabs have done. */
interface SoFar {
  /** Changes by any tab. */
  readonly changes: number
  /** So often a write by any tab has changed a root record in the file. */
  readonly roots: number
  readonly leftOut: LeftOut | undefined
}

/** What all tabs share. */
export interface Session {
  readonly world: World
  readonly medium: Medium
  /** Size of the page cache. */
  readonly pages: number
  readonly engine: Engine
  /** The disk does not keep the order of so many flushes. */
  readonly loose: number
  readonly clock: { now: number; ahead: number }
  /** What the file may show: every state so far as the tab saw it that wrote last. */
  past: Past
  leftOut?: LeftOut | undefined
  rejected?: Rejected
  /** Changes by any tab. */
  changes: number
  /** So often a write by any tab has changed a root record in the file. */
  roots: number
  /** The latest date before this turn, in ms since 1970. Each tab can have another one. */
  newest: number
  /** Files that were in the folder that each mount empties. */
  readonly old: number
  /** Only for an input that says what it wants to hit. */
  readonly aims?: Aims
}

/** Everybody goes on with what a mount shows, and later states are gone. */
function goOnFrom(shown: Shown, session: Session): void {
  const { version, oldest, lostSince, gapAt, changed, places } = shown
  const { past, medium } = session
  session.past = past.fork()
  session.past.goBackTo(version, changed)
  // Somebody has seen the loss, and the record that says so can still go in a power cut. Then the older one tells of the loss again.
  session.past.lostSince = lostSince ?? (medium.isSaved ? undefined : past.lostSince)
  if (session.past.lostSince === undefined)
    session.past.seenSince = past.lostSince ?? past.seenSince
  session.past.gapAt = gapAt
  const state = past.stateAt(version)
  if (medium.isSaved) state.keepNumbers(state)
  state.mayBe(past.stateAt(oldest))
  medium.renew(state.foundIn(places))
  state.giveUp(medium)
}

/** Sleeps with nothing to do before a turn counts as over. Retries of a full disk need some. */
const IDLE_SLEEPS = 4
/** So often a disk Worker may let others go on in one turn before it counts as never coming to rest. */
const PAUSES_MOST = 50_000
const PROBED = Object.values(Survival).filter((kind) => kind !== Survival.ALL)
/** So often a block has to be asked for before it counts as gone: a device can hesitate, and give it a moment later. */
const LOOKS_LEAST = 3
/** What a block should have, when no file that is left says so. No block is ever like that. */
const NOT_KNOWN = new Uint8Array()
/** How far from the newest write a probe looks. */
const PROBE_DEPTH = 8

/** One tab with the volume: its disk Worker and its programs, on a medium that outlives them. */
export class Tab {
  private readonly device: Device
  private readonly reach: Reach
  private past: Past
  /** What its mount has found. */
  private found: Shown
  /** The blocks of its last commit that are not on the disk, when it could not know that. */
  private unseenBlocks: ReadonlySet<number> = new Set()
  private readonly pick: Pick
  private turn: Turn
  private requests: readonly Op[] = []
  private volume: Volume | undefined
  private writer: Writer | undefined
  private idle = 0
  /** Times since the last request, and since the turn began, that the disk Worker let others go on. */
  private passed = 0
  /** Requests of the second program that were made in this turn. */
  private besides = 0
  private pauses = 0
  /** Settles when the tab is hidden, or gone. */
  private turnOver = Promise.withResolvers<void>()
  /** Gives a hidden tab the volume's lock. */
  private giveLock = (): void => {}
  private isReturning = false
  private isGone = false
  /** The session when this tab was hidden. */
  private whenHidden: SoFar = { changes: 0, roots: 0, leftOut: undefined }
  /** The file has what this tab never saw, so it must not go on. */
  private isStale = false
  /** Mounts of copies in between are not the disk Worker at work. */
  private isProbing = false

  constructor(
    private readonly session: Session,
    private readonly program: VolumeProgram,
    turn: Turn,
    /** What a mount finds that can read everything. */
    whole: Shown,
  ) {
    const { world, medium, engine, past } = session
    this.turn = turn
    this.past = past
    this.found = whole
    this.pick = (stream, options) => world.pick(stream, options)
    this.device = new Device(
      medium,
      engine,
      turn,
      {
        note: (what) => world.note(what),
        sometimes: (witness) => world.sometimes(witness),
        tore: () => world.sometimes(TornWitness.TORN_ROOT),
        changedRoot: () => {
          session.roots += 1
        },
        during: () => this.meanwhile(),
        beforeFlush: () => this.probe(),
        flushed: () => {
          // Else there is nothing yet that the page has heard.
          if (this.device.flushed === 1 && this.volume?.lostSince !== undefined)
            this.settle(this.volume.lostSince)
        },
        hidden: () => this.letGo(),
        restless: () => {
          world.always(DiskCheck.ANSWERS, false, "the disk Worker opens its file without end")
        },
        unknown: (what) => {
          world.always(
            DiskCheck.NAMED,
            false,
            "a write of a kind that the simulator doesn't know",
            what,
          )
        },
      },
      this.pick,
      session.aims,
    )
    this.reach = new Reach(this.device, medium)
  }

  /** Nothing is left of it. */
  get isOver(): boolean {
    return this.isGone
  }
  /** The requests that no answered `fsync` covers. */
  get unsaved(): readonly Op[] {
    return this.requests.slice(this.writer?.saved ?? 0)
  }

  /** The first turn. */
  async open(requests: readonly Op[]): Promise<void> {
    this.requests = requests
    void this.run()
    await this.turnOver.promise
  }

  /** Every later one. `fileShows` is what a mount finds just before that. */
  async comeBack(turn: Turn, fileShows: string): Promise<void> {
    this.turn = turn
    this.isStale = !this.past.knows(fileShows) && !this.isLeftOutThere
    this.requests = this.requests.concat(turn.ops.flat())
    this.idle = 0
    this.besides = 0
    this.turnOver = Promise.withResolvers()
    this.isReturning = true
    this.device.begin(turn)
    this.volume!.checkpointAt = turn.checkpointAt
    this.giveLock()
    await this.turnOver.promise
  }

  /**
   * The file has a commit that this tab leaves out, until the tab writes its record. That is no news as long as nobody else has written
   * one: without that, no mount finds anything that came after such a commit.
   */
  private get isLeftOutThere(): boolean {
    const { roots, leftOut } = this.whenHidden
    return leftOut?.commit !== undefined && this.session.roots === roots
  }

  private async run(): Promise<void> {
    const { device, program, session, turn } = this
    const { world, pages, clock } = session
    // A mount can make the file longer.
    const before = session.medium.copy()
    this.keepRejected(before)
    program.hearLogs((text) => {
      // A tab that is stopped in the middle of a call of its file.
      if (device.isOver) return
      this.expectFault("an error is logged that no fault of the disk explains", text)
    })
    try {
      const file = await program.openFile(device.storage)
      this.volume = program.mount({ pages, checkpointAt: turn.checkpointAt, file, clock })
      this.adopt(this.volume, before)
      const { refused } = this
      device.mounted()
      world.note("mounted")
      if (this.volume.goesOnFreeing) world.sometimes(DiskWitness.FREED_SOME)
      this.writer = this.newWriter(this.volume)
      this.volume.onPage = () => this.goOn()
      this.listen(this.volume, before, refused)
      await this.volume.run({
        sleep: (_, limitMs) => this.sleep(limitMs),
        // With its file closed the disk Worker is not at work. It is somebody else's mount that gave a lock back.
        pause: () => {
          if (!device.isOver && !this.volume!.isAway) this.meanwhile()
        },
        takeLock: () => this.hide(),
      })
    } catch (error) {
      this.ended(error)
    }
    this.finish()
  }

  /** The mount is there. When the device has not given all to it, it may have left out the last commit. */
  private adopt(volume: Volume, before: Medium): void {
    const { session } = this
    const reads = this.device.mountReads
    if (!reads.every((isThere) => isThere)) this.adoptUnread(volume, before, reads)
    goOnFrom(this.found, session)
    session.leftOut = leftOutOf(session.past, session.leftOut)
    this.past = session.past
    this.miss(this.found.unseen)
  }
  private adoptUnread(volume: Volume, before: Medium, reads: readonly boolean[]): void {
    const { session, program, device } = this
    if (program.hearsOfSeenLoss(plainFile(before), device.recordsUnread)) this.takeBackSeenLoss()
    const { found } = this
    const unseen = this.unseenIn(before)
    if (unseen.size > 0) session.past = pastWithRejected(before, session)
    const refused = this.refused
    const shown = audit(session.world, program, before, { ...session, reads, refused, unseen })
    if (shown === undefined) this.fail()
    if (shown.group > found.group) this.goByUnseen(volume, shown, unseen)
    if (shown.group >= found.group) return
    // Two commits can look alike, and one can have two numbers.
    const isSame =
      shown.version === found.version && program.beginsAnew(plainFile(before), found.group)
    if (isSame) this.found = shown
    else this.leaveOut(volume, before, shown)
  }
  private takeBackSeenLoss(): void {
    const { session, found } = this
    const past = session.past.fork()
    past.lostSince ??= past.seenSince
    session.past = past
    this.found = { ...found, lostSince: past.lostSince }
  }
  /**
   * Contents of the last commit are missing, and no root record that this mount can read says that it counts. So this mount leaves it out.
   * Until its log is wiped for certain, a later mount can find it again, also when this one is stopped before it has found out. The first
   * mount that leaves it out has all states up to that commit.
   */
  private keepRejected(before: Medium): void {
    const { session, program, found } = this
    if (found.version === session.past.latest) return
    const pieces = program.logPieces(plainFile(before))
    const own = pieces.filter(({ group }) => group === found.group + 1)
    if (own.length === 0) return
    const blocks = own.flatMap(({ first, last }) => program.blocksFrom(first, last))
    const log = blocksOf(before, blocks)
    if (session.rejected && isStillThere(before, log, session.rejected)) return
    session.rejected = { ...log, past: session.past }
  }
  /** What the device has not given so far, however often it was asked. It forgets that once the volume is there. */
  private get refused(): ReadonlySet<number> {
    return new Set(this.device.unread.keys())
  }
  /** The blocks of the last commit that never got to the disk. None when the mount could find that out. */
  private unseenIn(before: Medium): ReadonlySet<number> {
    const { program, device, found } = this
    const hurt = program.hurtIn(plainFile(before), found.group + 1) ?? []
    const blocks = hurt.map(({ block }) => block)
    return new Set(blocks.every((block) => device.unread.has(block)) ? blocks : [])
  }
  /**
   * The log of the last commit has got to the disk, and its contents have not. While the device refuses their blocks, a mount can't know
   * that, and an `fsync` could have answered 0 for them. So it goes by that commit.
   */
  private goByUnseen({ group }: Volume, shown: Shown, unseen: ReadonlySet<number>): void {
    const { session, found } = this
    const { world } = session
    world.note(`shows state ${shown.version}, and not all of it is there`)
    const isRight = group === found.group + 1 && unseen.size > 0
    const wrong = "a mount goes by a commit that is not there, and could know that"
    world.always(DiskCheck.STATE, isRight, wrong, `group ${group}, and not ${found.group}`)
    if (!isRight) this.fail()
    this.found = shown
    this.unseenBlocks = unseen
  }
  /** By the first flush the page has to have heard of these. A file that was deleted while it was open has blocks too, but no place. */
  private miss(places: readonly Place[]): void {
    const { session, found, unseenBlocks } = this
    const { past, medium } = session
    for (const block of unseenBlocks) medium.miss(block, NOT_KNOWN)
    for (const { path, page, block } of places)
      medium.miss(block, past.stateAt(found.version).withoutPage(path, page))
  }
  /** That is only right when what the mount could read does not say that this commit counts. And the page has to hear of it. */
  private leaveOut(volume: Volume, before: Medium, shown: Shown): void {
    const { session, program, found } = this
    const { world, past } = session
    const { group, lostSince } = volume
    world.note(`shows state ${shown.version} without what cannot be read`)
    const commit = program.onlyConfirmedIn(plainFile(before), this.device.recordsUnread)
    const isRight = group === commit?.before
    const wrong = "a mount leaves out a commit that counts by what it could read"
    world.always(DiskCheck.STATE, isRight, wrong, `group ${group}, and not ${found.group}`)
    // `audit` has looked whether that is the right time.
    const hears = "a mount leaves out a commit, and the page hears nothing"
    world.always(DiskCheck.REPLIES, lostSince !== undefined, hears)
    if (!isRight || lostSince === undefined) this.fail()
    const there = blocksOf(before, commit.blocks)
    session.leftOut = { told: lostSince, commit: { ...there, past, version: found.version } }
    this.found = shown
    this.keepRejected(before)
  }
  private fail(): never {
    this.device.isOver = true
    throw new Stopped()
  }

  private finish(): void {
    const { device, volume } = this
    const { world, medium } = this.session
    const { end, survivors } = this.turn
    const hasMissed = end === End.POWER && !medium.has(survivors)
    device.isOver = true
    this.isGone = true
    if (!volume) goOnFrom(this.found, this.session)
    if (volume && volume.trees > 0) world.sometimes(DiskWitness.NEW_TREE)
    for (const check of [
      DiskCheck.REPLIES,
      DiskCheck.CONTENTS,
      DiskCheck.GIVES,
      DiskCheck.ANSWERS,
      DiskCheck.GOES_ON,
      DiskCheck.HARM,
      DiskCheck.NAMED,
    ]) {
      world.always(check, true, "")
    }
    if (end === End.POWER) {
      world.note(`${end}, ${describeSurvivors(survivors)}`)
      medium.cutPower(survivors, this.pick)
    } else world.note(End.KILL)
    this.noteTurn(hasMissed ? 1 : 0)
    this.turnOver.resolve()
  }

  /** The page asks for it at any time. */
  private letGo(): void {
    if (this.turn.end !== End.HIDE || !this.volume) return
    this.session.world.note("is told to hide")
    this.volume.letGo()
  }

  /** The file is closed, and the lock comes with the next turn. */
  private hide(): Promise<void> {
    const { changes, roots, leftOut } = this.session
    this.whenHidden = { changes, roots, leftOut }
    const { promise, resolve } = Promise.withResolvers<void>()
    this.giveLock = resolve
    this.session.world.note("hidden")
    this.noteTurn()
    this.turnOver.resolve()
    return promise
  }

  /** A sweep reads from this how far it has to go, and a test whether all came that a case has planned. */
  private noteTurn(missed = 0): void {
    const { turnNote } = this.device
    const note: TurnNote = {
      ...turnNote,
      pauses: this.pauses,
      missed: turnNote.missed + missed,
    }
    this.session.world.note(note)
    this.pauses = 0
  }

  private newWriter(volume: Volume): Writer {
    const { device, session, reach, program } = this
    const { world, medium } = session
    return new Writer(volume, this.past, {
      isOver: () => device.isOver,
      now: () => dateOf(session.clock),
      faults: () => device.faults,
      flushes: () => medium.flushes,
      note: (what) => world.note(what),
      changed: () => {
        session.changes += 1
        const isWrong = this.isStale && !volume.isAway
        world.always(DiskCheck.STATE, !isWrong, "a tab goes on over what another one has saved")
      },
      failed: (what, since) => {
        this.expectFault("a call failed that no fault of the disk can reach", what, since)
      },
      misread: (what) => {
        world.always(DiskCheck.CONTENTS, false, "a program reads what nobody has written", what)
      },
      misgiven: (what) => {
        world.always(
          DiskCheck.GIVES,
          false,
          "a file gets a number or a time that it must not have",
          what,
        )
      },
      notSaved: (result) => {
        if (result === -program.Errno.IO) this.answersError(volume)
      },
      saved: () => {
        reach.saved()
        // All that this tab shows is saved, so nothing else may come back.
        session.leftOut = undefined
        this.answersZero()
        if (device.faults > 0) world.sometimes(DiskWitness.RECOVERED)
        if (device.endings > 0) world.sometimes(DiskWitness.REOPENED)
        if (device.hasReturned) world.sometimes(DiskWitness.TAKEN_BACK)
      },
    })
  }

  /** `before`: what was there when the mount began. `refused`: blocks of that which the device has not given to it. */
  private listen(volume: Volume, before: Medium, refused: ReadonlySet<number>): void {
    volume.onDoubt = () => this.hearsOfDoubt(volume)
    if (volume.lostSince === undefined) return this.hearsNothing(refused)
    this.hearsOfLoss(volume, timesToTell(this.program, before, this.found, refused))
  }
  /** Without a root record a mount says something in any case. And with all contents it knows what one that can read everything does. */
  private hearsNothing(refused: ReadonlySet<number>): void {
    const { session, device, found } = this
    const hasContents = Array.from(refused).every((block) => device.recordsUnread.has(block))
    const isRight = found.lostSince === undefined || !hasContents
    const cause = "a mount can know what is missing, and the page hears nothing"
    session.world.always(DiskCheck.REPLIES, isRight, cause, `since ${found.lostSince}`)
  }
  /** The page hears that saved changes are missing, or may be. `times`: until when all changes are there for certain. */
  private hearsOfLoss({ lostSince }: Volume, times: readonly Span[]): void {
    const { past, session } = this
    const since = `since ${lostSince}`
    session.world.note(`the page hears that changes ${since} may be missing`)
    if (lostSince === undefined || lostSince === past.lostSince) return
    this.expectFault("the page hears of a loss that no fault explains", since, 0)
    const isTime = isWithin(lostSince, times)
    const cause = "the page hears of another time than that until which all changes are there"
    session.world.always(DiskCheck.REPLIES, isTime, cause, since)
  }
  /**
   * The mount has told nothing, and then the device does not give all of the commit that it has found. The first flush settles
   * that: from then on whatever is not saved is this mount's own, and an `fsync` for that has to fail.
   */
  private hearsOfDoubt(volume: Volume): void {
    const { world } = this.session
    const { flushed, unread } = this.device
    const isFirst = flushed === 1
    const late = "the page hears of a loss, and only this mount can have written that"
    world.always(DiskCheck.REPLIES, isFirst, late, `${flushed} flushes`)
    this.hearsOfLoss(volume, this.found.before)
    const hasLooked = Array.from(unread.values()).some((looks) => looks >= LOOKS_LEAST)
    const early = "the page hears of a loss, and nobody has looked at the block again"
    world.always(DiskCheck.REPLIES, hasLooked, early, `blocks ${Array.from(unread.keys()).join()}`)
    if (isFirst) this.settle(volume.lostSince!)
  }
  /** What the device has not given by now of the commit that the mount has found may be missing from here on, and nothing else. */
  private settle(since: number): void {
    const { session, device, past, found } = this
    const { world, medium } = session
    for (const { block } of medium.lost.concat(medium.missing)) {
      const looks = device.unread.get(block) ?? 0
      if (looks < LOOKS_LEAST) continue
      world.note(`block ${block} may be missing, and the page knows`)
      medium.tell(block, since, past.pictureAt(found.version))
    }
  }
  /** A program hears that all is saved. */
  private answersZero(): void {
    const { session, past } = this
    const { world, medium, loose } = session
    if (loose > 0 || medium.isSaved) return
    // A power cut right here may take no more than what the page knows. Later somebody could have written the block again.
    const copy = medium.copy()
    copy.cutPower(NOTHING_SURVIVES, this.pick)
    this.isProbing = true
    audit(world, this.program, copy, { ...session, past })
    this.isProbing = false
  }

  /** A program hears that something is not saved, because of the disk. */
  private answersError(volume: Volume): void {
    const { device, session, reach, turn } = this
    const { unread, unnamed } = device
    if (unread.size === 0 || turn.refusals > 0 || reach.hasOtherReason(volume)) return
    // Whoever reads there gets an error. The next save has only to do with what this mount has written, and no saved commit has.
    const isRight = Array.from(unread.keys()).some((block) => unnamed.has(block))
    const cause = "an fsync fails, and the device gives all that has to be written"
    const which = `blocks ${Array.from(unread.keys()).join()}`
    session.world.always(DiskCheck.REPLIES, isRight, cause, which)
  }

  /** Something failed. It began after so many faults, or since the disk Worker has slept. */
  private expectFault(cause: string, what: string, since?: number): void {
    const { session, reach, volume } = this
    session.world.always(DiskCheck.REPLIES, reach.explains(volume, since), cause, what)
  }

  private ended(error: unknown): void {
    const { device, volume, session } = this
    const { endings, faults } = device
    if (device.isOver) return
    const { world } = session
    const text = String(error)
    world.note(`ended by ${text}`)
    if (!volume) {
      world.always(DiskCheck.OPENS, faults > 0 || endings > 0, "a volume does not open", text)
      return
    }
    if (volume.isGivenUp) {
      // Another tab's record looks the same whether that tab has saved something or not.
      const wasThere =
        session.changes !== this.whenHidden.changes || session.roots !== this.whenHidden.roots
      // The device gave it too late for this mount to go by it. Only a new one can look at what it leads to.
      const isBehind = device.newestLate > volume.record
      // Nobody goes on after a root record of its own that is there only in part. An old piece says nothing.
      const isAllowed =
        (this.isReturning && (wasThere || this.isStale)) || device.hasTornRoot || isBehind
      world.always(DiskCheck.GOES_ON, isAllowed, "a mount ends though nobody else was there", text)
      world.sometimes(DiskWitness.DISPLACED)
      return
    }
    this.expectFault("the disk Worker ended by itself", text)
    volume.answerSyncs()
  }

  /** The disk Worker does something again after the tab came back. From here on the file has to show what it knows. */
  private arrive(): void {
    if (!this.isReturning) return
    this.isReturning = false
    this.device.mounted()
    const { session, past } = this
    if (this.isStale) {
      session.world.note("goes on, though another tab has written")
      return
    }
    // What it could not save before it was hidden goes to the file now, which another hidden tab does not know yet.
    if (past.latest > past.confirmed) session.changes += 1
    past.confirmLike(session.past)
    session.past = past
    session.leftOut = leftOutOf(past, this.whenHidden.leftOut ?? session.leftOut)
  }

  // ---- The program's turn ----

  private sleep(limitMs: number): void {
    const { device, writer, volume, session } = this
    if (device.isOver) throw new Stopped()
    device.slept()
    const cause = "a volume saves nothing any more, though no flush or read has failed"
    session.world.always(DiskCheck.REPLIES, this.reach.isSaving(volume!), cause)
    this.reach.slept()
    if (volume!.isStuck) {
      session.world.always(DiskCheck.GOES_ON, false, "a volume that was taken back stays closed")
      device.isOver = true
      throw new Stopped()
    }
    if (volume!.isAway) {
      this.sleepHidden()
      return
    }
    this.arrive()
    const next = this.requests[writer!.done]
    if (!next || volume!.waitsForPage) {
      this.rest(limitMs)
      return
    }
    // A call for the middle of a commit waits until one starts.
    const comes = next.busy && !volume!.isTaken && Number.isFinite(limitMs)
    if (comes) {
      session.clock.now += limitMs
      return
    }
    this.passed = 0
    session.clock.now += writer!.step(next)
  }

  /** The programs of a hidden tab go on. When it is seen again, the disk Worker first waits for the lock. */
  private sleepHidden(): void {
    const writer = this.writer!
    this.requests = this.requests.concat(this.turn.hidden)
    while (writer.done < this.requests.length && !this.volume!.waitsForPage) {
      this.session.clock.now += writer.step(this.requests[writer.done]!)
    }
    this.volume!.takeBack()
  }

  private rest(limitMs: number): void {
    const { volume, session } = this
    const isForgotten = volume!.waitsForPage || (volume!.isAwaited && !Number.isFinite(limitMs))
    session.world.always(
      DiskCheck.ANSWERS,
      !isForgotten,
      "the disk Worker sleeps while a program waits for it",
    )
    this.idle += 1
    if (Number.isFinite(limitMs) && this.idle <= IDLE_SLEEPS) {
      this.session.clock.now += limitMs
      return
    }
    this.probe()
    if (this.turn.end === End.HIDE) {
      this.letGo()
      return
    }
    this.device.isOver = true
    throw new Stopped()
  }

  /** Another program's calls while the disk Worker writes, or between two of its steps in memory. */
  private meanwhile(): void {
    if (this.isProbing) return
    this.arrive()
    const { writer, past, session } = this
    if (!writer || writer.isCalling) return
    this.pauses += 1
    if (this.pauses > PAUSES_MOST) {
      session.world.always(DiskCheck.ANSWERS, false, "the disk Worker never comes to rest")
      this.device.isOver = true
      throw new Stopped()
    }
    if (this.volume!.waitsForPage) {
      this.goBeside(writer)
      return
    }
    while (!this.volume!.waitsForPage) {
      const next = this.requests[writer.done]
      if (!next?.busy || this.isEarly(next)) return
      const { latest } = past
      writer.step(next)
      if (past.latest > latest) session.world.sometimes(DiskWitness.CHANGED_MEANWHILE)
    }
  }
  /** The first program waits, and another one changes something. */
  private goBeside(writer: Writer): void {
    for (;;) {
      const next = this.turn.beside[this.besides]
      if (!next || this.isEarly(next)) return
      this.besides += 1
      writer.make(next)
    }
  }
  /** Whether a request still lets the disk Worker go on. */
  private isEarly({ skip }: Op): boolean {
    this.passed = this.passed < skip ? this.passed + 1 : 0
    return this.passed > 0
  }

  /** The page is there that the program has waited for. */
  private goOn(): void {
    const { device, session, writer } = this
    if (device.isOver) return
    session.world.sometimes(DiskWitness.WAITED_FOR_PAGE)
    session.clock.now += writer!.step(this.requests[writer!.done]!)
  }

  /** Try some power cuts here and now, each on a copy. Before a flush, most is at stake. */
  private probe(): void {
    if (this.device.isOver || this.device.isMounting) return
    // One before this has tried all that such a power cut could do.
    if (this.session.medium.isIdle) return
    if (this.session.loose > 0) {
      this.probeLoosely()
      return
    }
    const { session } = this
    const { world, medium } = session
    for (let left = this.turn.probes; left > 0 && !medium.isSaved; left--) {
      const survivors = {
        kind: PROBED[this.pick("probe", PROBED.length)]!,
        at: this.pick("probe", PROBE_DEPTH),
        lengthsLost: this.pick("probe", 3),
      }
      const copy = medium.copy()
      copy.cutPower(survivors, this.pick)
      this.isProbing = true
      const shown = audit(world, this.program, copy, { ...session, past: pastOn(copy, session) })
      this.isProbing = false
      if (shown !== undefined) continue
      world.note(`a power cut here, ${describeSurvivors(survivors)}`)
      return
    }
  }
  /** The same with a disk that does not keep the order of flushes. */
  private probeLoosely(): void {
    const { session } = this
    const { world, medium } = session
    this.isProbing = true
    try {
      for (let left = this.turn.probes; left > 0; left--) {
        liveOn(world, this.program, medium.copy(), session, this.pick)
      }
    } catch (error) {
      // Else the disk Worker that is at work here would take it for an answer of its file.
      world.always(
        OrderCheck.OPENS,
        false,
        "something ends after flushes out of order",
        String((error as Error).stack ?? error),
      )
    }
    this.isProbing = false
  }
}
