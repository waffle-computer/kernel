import { Errno } from "../../../../kernel/tables/files.ts"
import { ROOM_TRIES } from "../../../../kernel/tables/store.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import { NAMES_MOST } from "../../rust/limits.ts"
import { Ended } from "../calls.ts"
import { NamesCheck, NamesWitness } from "./checks.ts"
import { Acts, type Doing, type Judge, Program } from "./many-names-acts.ts"
import {
  AMPLE,
  type Beside,
  FILLED,
  LARGE,
  type ManyNamesInput,
  MOUNT_POINT,
  NamesAct,
  type NamesStep,
  pathOf,
  type PlainStep,
  SMALL,
  START_FOLDERS,
  startName,
  TOP,
} from "./many-names-input.ts"
import { type Expected, FolderNode, Names, type Node, Place } from "./many-names-model.ts"
import { HAS_CHANGES, LEFT_OUT } from "./many-names-notes.ts"
import { type NamesVolume, openNames, useRust, WatchedFile } from "./many-names-volume.ts"
import { type Finding, findingOf, fails, type Referee } from "./referee.ts"
import { hasRows, type InUse, isNameless, type Needs } from "./rows-needed.ts"

/** Before one in so many of the disk Worker's writes and flushes, somebody looks at what a power cut would leave. */
const PROBE_ONE_IN = 12
/**
 * So often the disk Worker looks for questions before an act counts as one that never ends. Folders that don't fit together push each
 * other out until the kernel gives up, and an act has a few calls.
 */
const ROUNDS_MOST = 4 * NAMES_MOST
/** A file says at most this, because each of its bytes does. */
const VALUE_MOST = 255

/** What a call needs that is about an open file. */
const NOTHING: Needs = { needs: [] }

/** The power is cut. Nobody takes that for a fault of a call. */
class PowerCut extends Ended {}

const splitAt = (path: string): readonly [folder: string, name: string] => {
  const last = path.lastIndexOf("/")
  return [path.slice(0, last) || TOP, path.slice(last + 1)]
}
const tell = ({ act, program, folder, name, toFolder, toName, value }: PlainStep): string =>
  `${program}: ${act} ${pathOf(folder, name)} ${pathOf(toFolder, toName)} ${value}`

class ManyNames implements Judge {
  names = new Names()
  /** The volume as it was after each change since the last sync, and before the first of them. */
  private past: Names[] = []
  private file = new WatchedFile()
  private volume: NamesVolume
  private programs: readonly Program[] = []
  private readonly acts = new Acts(this)
  /** Whoever makes the call that has just been answered. */
  private caller: Program | undefined
  /** What has changed since the last sync that has answered 0. */
  private unsaved = new Set<Node>()
  /** What others still do while the disk Worker is at work. */
  private beside: readonly Beside[] = []
  /** One of them does something now. */
  private isBeside = false
  private pauses = 0
  /** What went wrong first while the disk Worker was at work. */
  private wrong: unknown
  /** What a power cut in this step has left. */
  private left: MemoryFile | undefined

  constructor(
    private readonly input: ManyNamesInput,
    private readonly referee: Referee,
  ) {
    this.volume = openNames(this.file, AMPLE)
    this.fill()
    this.restart(this.file)
  }

  play(): void {
    for (const step of this.input.steps) {
      this.referee.note(tell(step))
      this.withPowerCut(() => this.step(step))
      this.lookAround()
    }
    this.finish()
  }

  // ---- The volume ----

  /** Somebody with larger tables has made all that is there at first. */
  private fill(): void {
    const { input, names } = this
    const calls = this.volume.programs[0]!
    const sure = (answer: number): number => {
      if (answer < 0) throw new Error(`the volume can't be filled: ${answer}`)
      return answer
    }
    for (const path of START_FOLDERS) {
      sure(calls.mkdir(path, 0o755))
      names.makeFolder(...splitAt(path)).apply()
    }
    const doings = new Program(0, calls)
    const files = [
      [FILLED, input.filled],
      [LARGE, input.large],
    ] as const
    let made = 0
    for (const [folder, count] of files)
      for (let i = 0; i < count; i++)
        this.run(doings, this.acts.of(doings, startStep(folder, startName(i), made++))!)
    sure(this.volume.save() ?? -Errno.AGAIN)
  }
  /** Another page opens the volume. */
  private restart(file: MemoryFile): void {
    this.file = new WatchedFile(file)
    this.volume = openNames(this.file, SMALL)
    const { volume } = this
    this.programs = volume.programs.map((calls, number) => new Program(number, calls))
    volume.onPause = () => this.pause()
    volume.onAnswered = () => this.answer()
    this.past = [this.names.copy()]
    this.unsaved = new Set()
  }

  // ---- One step ----

  private step(step: NamesStep): void {
    this.beside = step.beside
    this.pauses = 0
    try {
      this.doIt(step)
    } finally {
      this.beside = []
    }
    this.serveAll()
  }
  /** What no program does. */
  private readonly byDisk: Readonly<Partial<Record<NamesAct, (step: PlainStep) => void>>> = {
    [NamesAct.BE_LATE]: () => {
      this.volume.isLate = true
    },
    [NamesAct.ANSWER]: () => {
      this.volume.isLate = false
      this.volume.serve()
    },
    [NamesAct.PUT_DOWN]: () => this.volume.putDown(),
    [NamesAct.STEPS]: ({ value }) => this.volume.steps(value),
    [NamesAct.FILL_UP]: () => {
      this.file.isDiskFull = true
    },
    [NamesAct.HAVE_ROOM]: () => {
      this.file.isDiskFull = false
    },
    [NamesAct.CUT_POWER]: () => this.cutPower(),
  }
  private doIt(step: PlainStep): void {
    const byDisk = this.byDisk[step.act]
    if (byDisk) return byDisk(step)
    const program = this.programs[step.program]!
    if (!this.isFree(program, step.act)) return this.referee.note(`${LEFT_OUT} ${tell(step)}`)
    if (step.act === NamesAct.SYNC) return this.sync(program)
    if (step.act === NamesAct.END) return this.end(program)
    this.run(program, this.acts.of(program, step)!)
  }
  /** One that waits does nothing else, but it can end. */
  private isFree(program: Program, act: NamesAct): boolean {
    if (program.isCalling) return false
    // The page is there as long as the tables are, so it hears the answer to all that it has asked.
    return !program.waiting || (act === NamesAct.END && program !== this.programs[0])
  }
  private end(program: Program): void {
    if (program.waiting) this.referee.sometimes(NamesWitness.GAVE_UP)
    this.meet(program)
    program.end()
  }
  private run(program: Program, doing: Doing): void {
    const first = doing.next(0)
    if (!first.done) this.goOn(program, doing, first.value)
  }
  /** Makes one call after the other until the act is over or one has to wait. */
  private goOn(program: Program, doing: Doing, first: () => number): void {
    let call: (() => number) | undefined = first
    while (call) {
      program.isCalling = true
      const answer = call()
      program.isCalling = false
      if (program.calls.isWaiting) {
        program.waiting = { doing, call }
        return
      }
      this.caller = program
      program.calls.callIsOver()
      this.meet(program)
      program.needs = undefined
      const next = doing.next(answer)
      program.forget()
      call = next.done ? undefined : next.value
    }
  }
  /**
   * A call can fail for lack of rows that somebody else has only while both are made. `program` has an answer, and what that changes is
   * not in the model yet. The other one may have heard of too few rows before, and not after the change.
   */
  private meet(program: Program): void {
    for (const other of this.programs) {
      if (other === program || !(other.isCalling || other.waiting)) continue
      program.meets(other)
      other.meets(program)
      other.hasLacked ||= !hasRows(other.needs?.() ?? NOTHING, this.inUse(other))
    }
  }
  /** The disk Worker has answered somebody. */
  private answer(): void {
    for (const program of this.programs)
      program.calls.answered(() => {
        const { doing, call } = program.waiting!
        program.waiting = undefined
        this.referee.sometimes(NamesWitness.WAITED)
        this.goOn(program, doing, call)
      })
  }
  /** Everybody who waits gets an answer, unless the disk is late. */
  private serveAll(): void {
    const { volume, programs } = this
    if (volume.isLate) return
    this.referee.checked(NamesCheck.ENDS)
    for (let round = 0; programs.some(({ waiting }) => waiting); round++) {
      if (round === ROUNDS_MOST) fails(NamesCheck.ENDS, "a call waits without end")
      volume.serve()
    }
  }
  /** What was there when it began is saved when it answers 0. */
  private sync(program: Program): void {
    const { volume, file, past, unsaved } = this
    volume.isLate = false
    const before = past.length - 1
    this.unsaved = new Set()
    const { ticket, result } = program.calls.save()
    if (ticket !== undefined) volume.save()
    // Nobody hears an answer after a power cut.
    if (this.left) return
    const answer = ticket === undefined ? result : program.calls.saved(ticket)
    this.referee.note(`the sync answers ${answer}`)
    this.referee.checked(NamesCheck.SAVES)
    if (answer === 0) {
      this.past = this.past.slice(before)
      return
    }
    for (const node of unsaved) this.unsaved.add(node)
    if (answer !== -Errno.NOSPC || !file.isDiskFull)
      fails(NamesCheck.SAVES, "a sync fails for no reason", String(answer))
    this.referee.sometimes(NamesWitness.FULL)
  }

  // ---- While the disk Worker is at work ----

  /** The disk Worker takes any error of its file for one that it can go on after. So the first one is kept. */
  private pause(): void {
    if (this.left) throw new PowerCut()
    try {
      this.othersActNow()
    } catch (error) {
      if (!this.left) this.wrong ??= error
      throw error
    }
  }
  private othersActNow(): void {
    const now = this.pauses++
    if (this.referee.pick(PROBE_ONE_IN) === 1) this.probe()
    for (const { after, step } of this.beside) {
      if (after !== now) continue
      this.referee.note(`meanwhile ${tell(step)}`)
      this.isBeside = true
      try {
        this.doIt(step)
      } finally {
        this.isBeside = false
      }
    }
  }
  /** What the power leaves now if it is cut: everything, nothing that no flush has covered, or some of it. */
  private crashed(): MemoryFile {
    const kind = this.referee.pick(3)
    const keeps = (): boolean => (kind === 2 ? this.referee.pick(2) === 1 : kind === 0)
    return this.file.crashed(keeps, this.referee.pick(2) === 0)
  }
  /** Somebody with larger tables looks at it. So this is about what is on the disk, and not about what fits into memory. */
  private stateOf(file: MemoryFile): Names {
    this.referee.checked(NamesCheck.STATE)
    const other = openNames(new WatchedFile(file), AMPLE)
    const story = other.story()
    this.mustBeWhole(other)
    const { past } = this
    const at = past.findLastIndex((names) => names.story === story)
    this.referee.note(`${HAS_CHANGES} ${at} of ${past.length - 1}`)
    if (at >= 0) return past[at]!
    return fails(
      NamesCheck.STATE,
      "a power cut leaves folders as they never were since the last sync",
      differenceOf(past.at(-1)!.story, story),
    )
  }
  private probe(): void {
    this.stateOf(this.crashed())
  }
  private cutPower(): never {
    if (this.volume.isSaving) this.referee.sometimes(NamesWitness.CUT_IN_SAVE)
    this.left = this.crashed()
    throw new PowerCut()
  }
  /** Once the power is cut, nothing counts that this volume still does. */
  private withPowerCut(work: () => void): void {
    try {
      work()
    } catch (error) {
      if (!this.left) throw this.wrong ?? error
    }
    if (this.wrong !== undefined) throw this.wrong
    const { left } = this
    if (!left) return
    this.left = undefined
    this.names = this.stateOf(left).copy()
    this.restart(left)
  }

  // ---- What has to be true ----

  agree(what: string, answer: number, expected: Expected): boolean {
    const { volume, referee } = this
    const errno = Math.min(answer, 0)
    if (errno !== 0) referee.note(`${what}: ${errno}`)
    // It would have to wait for a save, and nobody can make one now.
    if (errno === -Errno.AGAIN && volume.isAway) return false
    if (errno !== expected.errno && this.mayLack(errno, expected)) return false
    referee.checked(NamesCheck.REPLIES)
    if (errno !== expected.errno)
      fails(
        NamesCheck.REPLIES,
        "a call answers something else than the folders say",
        `${what}: ${errno}, not ${expected.errno}`,
      )
    if (errno !== 0) return false
    expected.apply()
    return true
  }
  /** Whether the disk or the tables have too little room for the call, and it says which of the two. */
  private mayLack(errno: number, expected: Expected): boolean {
    const { caller, isFull, referee } = this
    const isOfDisk = errno === -Errno.NOSPC
    if (!isOfDisk && errno !== -Errno.NOMEM) return false
    const shortly = this.shortly(isOfDisk ? ROOM_TRIES : NAMES_MOST)
    if (!caller!.hasLacked && hasRows(expected, this.inUse(caller!, shortly)))
      return isOfDisk && isFull && Boolean(expected.grows)
    referee.sometimes(NamesWitness.TOO_MANY)
    // A full disk, or a row for a new file that nobody can make free, is no lack of memory.
    return !isOfDisk || isFull || expected.makesIn !== undefined
  }
  private get isFull(): boolean {
    return this.file.isDiskFull || this.volume.isRefusing
  }
  /** What has rows beside the call of `program`. */
  private inUse({ meanwhile }: Program, shortly: readonly Node[] = []): InUse {
    const { programs, mounted } = this
    const kept = programs.flatMap(({ uses }) => uses).concat(Array.from(meanwhile.kept))
    const unsaved = this.isFull ? Array.from(this.unsaved) : []
    return { kept, whole: unsaved.concat(shortly), mounted }
  }
  /**
   * What has rows only for some time: the folders that another call has needed meanwhile, and what is removed. A call misses these rows
   * only when its names were pushed out as often as it may ask.
   */
  private shortly(most: number): readonly Node[] {
    const { meanwhile, calls } = this.caller!
    if (calls.asked < most) return []
    return Array.from<Node>(meanwhile.needed).concat(this.removed)
  }
  /**
   * Files and folders whose removal isn't saved. That they excuse a call is an allowance for the core as it is. Two folders can push each
   * other out while the last row that the call lacks is one of these. Each of them finds room when it comes, and only a lack of room
   * makes the disk Worker save, so the call gives up before that. Once the core saves first, this goes, and the call in "a removed
   * folder keeps its row until a save" has to succeed.
   */
  private get removed(): readonly Node[] {
    return Array.from(this.unsaved).filter((node) => node.place === Place.DISK && isNameless(node))
  }
  /** The top of the volume in memory, when there is one. */
  private get mounted(): FolderNode | undefined {
    const node = this.names.top.names.get(MOUNT_POINT.slice(TOP.length))
    return node instanceof FolderNode ? node.cover : undefined
  }
  usesMount(): boolean {
    const { mounted } = this
    return this.programs.some(({ opened }) => opened.some((node) => node.place === mounted?.place))
  }
  changed(what: readonly Node[]): void {
    this.past.push(this.names.copy())
    for (const node of what) this.unsaved.add(node)
    if (this.isBeside) this.referee.sometimes(NamesWitness.MEANWHILE)
  }
  checked(check: string): void {
    this.referee.checked(check)
  }
  sometimes(witness: string): void {
    this.referee.sometimes(witness)
  }
  private mustBeWhole(volume: NamesVolume): void {
    // First what says the most. The audits find some of it too, in other words.
    this.referee.checked(NamesCheck.ONCE)
    const [odd] = volume.namesAtOdds()
    if (odd !== undefined) fails(NamesCheck.ONCE, "a name is in two places or in none", odd)
    this.referee.checked(NamesCheck.WHOLE)
    const [bad] = volume.problems()
    if (bad !== undefined) fails(NamesCheck.WHOLE, "an audit finds something", bad)
  }
  private lookAround(): void {
    this.mustBeWhole(this.volume)
    if (this.volume.disk.names.evicted > 0) this.referee.sometimes(NamesWitness.LEFT)
  }
  /** At the end everybody gets an answer, and all of it is saved. */
  private finish(): void {
    const { programs, file, volume } = this
    file.isDiskFull = false
    volume.isLate = false
    this.serveAll()
    for (const program of programs) program.end()
    this.sync(programs[0]!)
    this.lookAround()
    this.probe()
  }
}

/** So that no file says what the ones beside it say. */
const startStep = (folder: string, name: string, number: number): PlainStep => ({
  act: NamesAct.WRITE,
  program: 0,
  folder,
  name,
  toFolder: folder,
  toName: name,
  value: 1 + (number % VALUE_MOST),
})
/** The first lines that only one of the two has. */
function differenceOf(wanted: string, found: string): string {
  const [a, b] = [wanted.split("\n"), found.split("\n")]
  const lacks = a.filter((line) => !b.includes(line)).slice(0, 3)
  const has = b.filter((line) => !a.includes(line)).slice(0, 3)
  return `lacks ${JSON.stringify(lacks)}, has ${JSON.stringify(has)}`
}

export { useRust }
export function play(input: ManyNamesInput, referee: Referee): Promise<Finding | undefined> {
  return findingOf(() => new ManyNames(input, referee).play())
}
