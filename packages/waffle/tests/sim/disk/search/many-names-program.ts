import { Errno } from "../../../../kernel/tables/files.ts"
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
import { type Expected, FolderNode, Names, type Node } from "./many-names-model.ts"
import { type NamesVolume, openNames, useRust, WatchedFile } from "./many-names-volume.ts"
import { type Finding, findingOf, fails, type Referee } from "./referee.ts"
import { hasRows } from "./rows-needed.ts"

/** Before one in so many of the disk Worker's writes and flushes, somebody looks at what a power cut would leave. */
const PROBE_ONE_IN = 12
/**
 * So often the disk Worker looks for questions before an act counts as one that never ends. Folders that don't fit together push each
 * other out until the kernel gives up, and an act has a few calls.
 */
const ROUNDS_MOST = 4 * NAMES_MOST
const LACKS: readonly number[] = [-Errno.NOMEM, -Errno.NOSPC]
const START_VALUE = 1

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
  /** What others still do while the disk Worker is at work. */
  private beside: readonly Beside[] = []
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
    for (const [folder, count] of files)
      for (let i = 0; i < count; i++)
        this.run(doings, this.acts.of(doings, startStep(folder, startName(i)))!)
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
  /** What isn't done by a call that changes or reads names. */
  private readonly others: Readonly<
    Partial<Record<NamesAct, (program: Program, step: PlainStep) => void>>
  > = {
    [NamesAct.SYNC]: (program) => this.sync(program),
    [NamesAct.END]: (program) => this.end(program),
    [NamesAct.BE_LATE]: () => {
      this.volume.isLate = true
    },
    [NamesAct.ANSWER]: () => {
      this.volume.isLate = false
      this.volume.serve()
    },
    [NamesAct.PUT_DOWN]: () => this.volume.putDown(),
    [NamesAct.STEPS]: (_, { value }) => this.volume.steps(value),
    [NamesAct.FILL_UP]: () => {
      this.file.isDiskFull = true
    },
    [NamesAct.HAVE_ROOM]: () => {
      this.file.isDiskFull = false
    },
    [NamesAct.CUT_POWER]: () => this.cutPower(),
  }
  private doIt(step: PlainStep): void {
    const program = this.programs[step.program]!
    const other = this.others[step.act]
    if (other) other(program, step)
    else this.begin(program, step)
  }
  private end(program: Program): void {
    if (program.isCalling) return
    // The page is there as long as the tables are, so it hears the answer to all that it has asked.
    if (program.waiting && program === this.programs[0]) return
    if (program.waiting) this.referee.sometimes(NamesWitness.GAVE_UP)
    program.end()
  }
  /** One that waits does nothing else. */
  private begin(program: Program, step: PlainStep): void {
    if (program.isCalling || program.waiting) return
    const doing = this.acts.of(program, step)
    if (doing) this.run(program, doing)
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
      const next = doing.next(answer)
      call = next.done ? undefined : next.value
      program.meanwhile.clear()
      this.othersSee(program)
    }
  }
  /** A call that is not over yet can fail for lack of rows that somebody else has only for a moment. */
  private othersSee({ uses, number }: Program): void {
    for (const other of this.programs) {
      if (other.number === number) continue
      for (const node of uses) other.meanwhile.add(node)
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
    const { volume, file, past } = this
    if (program.isCalling || program.waiting) return
    volume.isLate = false
    const before = past.length - 1
    const { ticket, result } = program.calls.save()
    if (ticket !== undefined) volume.save()
    // Nobody hears an answer after a power cut.
    if (this.left) return
    const answer = ticket === undefined ? result : program.calls.saved(ticket)
    this.referee.note(`the sync answers ${answer}`)
    this.referee.checked(NamesCheck.SAVES)
    if (answer === 0) this.past = this.past.slice(before)
    else if (!file.isDiskFull)
      fails(NamesCheck.SAVES, "a sync fails on a disk with room", String(answer))
    else this.referee.sometimes(NamesWitness.FULL)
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
      this.referee.sometimes(NamesWitness.MEANWHILE)
      this.doIt(step)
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
    const state = this.past.findLast((names) => names.story === story)
    if (state) return state
    return fails(
      NamesCheck.STATE,
      "a power cut leaves folders as they never were since the last sync",
      differenceOf(this.past.at(-1)!.story, story),
    )
  }
  private probe(): void {
    this.stateOf(this.crashed())
  }
  private cutPower(): never {
    if (this.pauses > 0) this.referee.sometimes(NamesWitness.CUT_IN_SAVE)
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
    if (errno !== expected.errno && LACKS.includes(errno) && this.mayLack(expected)) return false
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
  private mayLack({ needs }: Expected): boolean {
    const { programs, volume, file, mounted } = this
    const kept: readonly Node[] = programs.flatMap(({ uses, meanwhile }) =>
      uses.concat(Array.from(meanwhile)),
    )
    if (!hasRows(needs, kept, mounted)) {
      this.referee.sometimes(NamesWitness.TOO_MANY)
      return true
    }
    return file.isDiskFull || volume.isRefusing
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
  changed(): void {
    this.past.push(this.names.copy())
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

const startStep = (folder: string, name: string): PlainStep => ({
  act: NamesAct.WRITE,
  program: 0,
  folder,
  name,
  toFolder: folder,
  toName: name,
  value: START_VALUE,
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
