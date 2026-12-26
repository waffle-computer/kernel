import type { Aims, Target } from "./aims.ts"
import { audit } from "./audit.ts"
import { DiskCheck, DiskWitness, OrderCheck, TornWitness } from "./checks.ts"
import {
  describeSurvivors,
  Device,
  Stopped,
  type Engine,
  type Fault,
  type IoPoint,
} from "./device.ts"
import { answered, type Called } from "./doubt.ts"
import type { History } from "./history.ts"
import { NOTHING_SURVIVES, Survival, type Medium, type Pick, type Survivors } from "./medium.ts"
import type { Model, Op } from "./model.ts"
import { liveOn } from "./order.ts"
import { Reach } from "./reach.ts"
import type { TurnNote } from "./trace.ts"
import { type World } from "../engine.ts"
import type * as volumeProgram from "./volume-program.ts"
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
  /** Changes by any tab. */
  changes: number
  /** So often a write by any tab has changed a root record in the file. */
  roots: number
  /** What an `fsync` has called saved although a failed flush had lost it. */
  readonly called: Called
  /** Files that were in the folder that each mount empties. */
  readonly old: number
  /** Only for an input that says what it wants to hit. */
  readonly aims?: Aims
}

/** Sleeps with nothing to do before a turn counts as over. Retries of a full disk need some. */
const IDLE_SLEEPS = 4
/** So often a disk Worker may let others go on in one turn before it counts as never coming to rest. */
const PAUSES_MOST = 50_000
const PROBED = Object.values(Survival).filter((kind) => kind !== Survival.ALL)
/** So often a block has to be asked for before it counts as gone. */
const LOOKS_LEAST = 2
/** How far from the newest write a probe looks. */
const PROBE_DEPTH = 8

/** One tab with the volume: its disk Worker and its programs, on a medium that outlives them. */
export class Tab {
  private readonly device: Device
  private readonly reach: Reach
  private readonly past: Past
  /** The state that its mount has found. */
  private readonly found: number
  /** The last state that this mount has called saved. */
  private vouched: Model | undefined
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
  /** Changes by any tab when this one was hidden. */
  private changesWhenHidden = 0
  private rootsWhenHidden = 0
  /** The file has what this tab never saw, so it must not go on. */
  private isStale = false
  /** Mounts of copies in between are not the disk Worker at work. */
  private isProbing = false

  constructor(
    private readonly session: Session,
    private readonly program: VolumeProgram,
    turn: Turn,
  ) {
    const { world, medium, engine, past } = session
    this.turn = turn
    this.past = past
    this.found = past.latest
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
    this.isStale = !this.past.knows(fileShows)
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

  private async run(): Promise<void> {
    const { device, program, session, turn } = this
    const { world, pages, clock } = session
    program.hearLogs((text) => {
      // A tab that is stopped in the middle of a call of its file.
      if (device.isOver) return
      this.expectFault("an error is logged that no fault of the disk explains", text)
    })
    try {
      const file = await program.openFile(device.storage)
      this.volume = program.mount({ pages, checkpointAt: turn.checkpointAt, file, clock })
      device.mounted()
      world.note("mounted")
      if (this.volume.goesOnFreeing) world.sometimes(DiskWitness.FREED_SOME)
      this.writer = this.newWriter(this.volume)
      this.volume.onPage = () => this.goOn()
      this.listen(this.volume)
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

  private finish(): void {
    const { device, volume } = this
    const { world, medium } = this.session
    const { end, survivors } = this.turn
    const hasMissed = end === End.POWER && !medium.has(survivors)
    device.isOver = true
    this.isGone = true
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
    this.changesWhenHidden = this.session.changes
    this.rootsWhenHidden = this.session.roots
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
        if (result === -program.Errno.IO) this.answersError()
      },
      saved: (version) => {
        reach.saved()
        this.answersZero(volume, version)
        if (device.faults > 0) world.sometimes(DiskWitness.RECOVERED)
        if (device.endings > 0) world.sometimes(DiskWitness.REOPENED)
        if (device.hasReturned) world.sometimes(DiskWitness.TAKEN_BACK)
      },
    })
  }

  private listen(volume: Volume): void {
    volume.onDoubt = () => this.hearsOfDoubt(volume)
    if (volume.lostSince !== undefined) this.hearsOfLoss(volume)
  }
  /** The page hears that saved changes are missing, or may be. */
  private hearsOfLoss(volume: Volume): void {
    const { past, session } = this
    const since = `since ${volume.lostSince}`
    session.world.note(`the page hears that changes ${since} may be missing`)
    if (volume.lostSince !== past.lostSince)
      this.expectFault("the page hears of a loss that no fault explains", since, 0)
  }
  /**
   * The mount has told nothing, and then the device does not give all of the commit that it has found. The first flush settles
   * that: from then on whatever is not saved is this mount's own, and an `fsync` for that has to fail.
   */
  private hearsOfDoubt(volume: Volume): void {
    this.hearsOfLoss(volume)
    const { flushed } = this.device
    const cause = "the page hears of a loss, and only this mount can have written that"
    this.session.world.always(DiskCheck.REPLIES, flushed === 1, cause, `${flushed} flushes`)
    // A mount may say so from now on, also when no `fsync` has answered by then.
    this.past.lostSince = volume.lostSince
    this.settle(volume, this.found)
  }
  /** Lost blocks that this state has: from now on they may be missing if the page knows, and must not if it doesn't. */
  private settle(volume: Volume, version: number): void {
    const { past, found, session, device } = this
    const { world, medium, called } = session
    const told = volume.lostSince
    for (const { block, isKnown } of answered({ past, medium, called, found, version, told })) {
      const what = isKnown ? "knows" : "has not heard"
      world.note(`block ${block} may be missing, and the page ${what}`)
      // A device can hesitate and give it a moment later.
      const hasLooked = !isKnown || (device.unread.get(block) ?? 0) >= LOOKS_LEAST
      const cause = "the page hears of a loss, and nobody has looked at the block again"
      world.always(DiskCheck.REPLIES, hasLooked, cause, `block ${block}`)
    }
  }
  /** A program hears that all of this state is saved. */
  private answersZero(volume: Volume, version: number): void {
    const { past, session } = this
    const { world, medium, pages, clock, loose } = session
    const asked = past.stateAt(version)
    this.vouched = asked
    this.settle(volume, version)
    if (loose > 0 || !medium.lost.some((lost) => asked.uses(lost))) return
    // A power cut right here may take no more than what the page knows. Later somebody could have written the block again.
    const copy = medium.copy()
    copy.cutPower(NOTHING_SURVIVES, this.pick)
    this.isProbing = true
    audit(world, this.program, copy, { past, pages, clock })
    this.isProbing = false
  }

  /** A program hears that something is not saved, because of the disk. */
  private answersError(): void {
    const { device, session, vouched } = this
    const { medium, world } = session
    const { unread, faults, failedReads } = device
    if (!vouched || unread.size === 0 || faults > failedReads || this.turn.refusals > 0) return
    // Its flush can have saved more than that, or another tab's, but then this mount need not know.
    const isSaved = (block: number): boolean => {
      const kept = medium.kept(block)
      return kept !== undefined && vouched.uses(kept)
    }
    // Whoever reads there gets an error. The next save has nothing to do with it.
    const isWrong = Array.from(unread.keys()).every(isSaved)
    const which = `block ${Array.from(unread.keys()).join(", ")}`
    world.always(DiskCheck.REPLIES, !isWrong, "an fsync fails for contents that are saved", which)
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
        session.changes !== this.changesWhenHidden || session.roots !== this.rootsWhenHidden
      // Nobody goes on after a root record of its own that is there only in part. An old piece says nothing.
      const isAllowed = (this.isReturning && wasThere) || device.hasTornRoot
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
    const { world, medium, past, pages, clock } = this.session
    for (let left = this.turn.probes; left > 0 && !medium.isSaved; left--) {
      const survivors = {
        kind: PROBED[this.pick("probe", PROBED.length)]!,
        at: this.pick("probe", PROBE_DEPTH),
        lengthsLost: this.pick("probe", 3),
      }
      const copy = medium.copy()
      copy.cutPower(survivors, this.pick)
      this.isProbing = true
      const shown = audit(world, this.program, copy, { past, pages, clock })
      this.isProbing = false
      if (shown !== undefined) continue
      world.note(`a power cut here, ${describeSurvivors(survivors)}`)
      return
    }
  }
  /** The same with a disk that does not keep the order of flushes. */
  private probeLoosely(): void {
    const { world, medium, past, pages, clock } = this.session
    // Nobody can tell what such a disk loses beside that.
    if (past.stateAt(past.latest).isInDoubt) return
    this.isProbing = true
    try {
      for (let left = this.turn.probes; left > 0; left--) {
        liveOn(world, this.program, medium.copy(), { past, pages, clock }, this.pick)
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
