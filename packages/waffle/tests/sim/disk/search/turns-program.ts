import {
  checkDisk,
  Head,
  isSaved,
  OpenFlag,
  PAGE,
  ROOT_INO,
  type SharedStore,
  StoreErrno as Errno,
  type StoreSizes,
} from "../../../kernel/core.ts"
import { Trouble, VolumeError } from "../../../../store/disk/damage.ts"
import { type DiskFile, HandleLost } from "../../../../store/disk/disk-file.ts"
import { readRoots } from "../../../../store/disk/root.ts"
import { Known } from "../known.ts"
import { TurnCheck, TurnWitness } from "./checks.ts"
import { mounted, type Mounted } from "./mounted.ts"
import { type Finding, findingOf, type Referee, Wrong } from "./referee.ts"
import { SharedFile, TabFile } from "./turns-file.ts"
import {
  Leaves,
  PATHS,
  TabAct,
  TABS,
  type TabStep,
  type TabTurn,
  type TurnsInput,
} from "./turns-input.ts"

const SIZES: StoreSizes = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
const NOT_THERE = -Errno.NOENT
/** What a file has that was made and never written. */
const EMPTY = 0
const MODE = 0o644
const LOOKS_MOST = 6
/** Of four looks at the file in a row that a tab takes when it comes back, one ends in the middle. */
const ENDS_ONE_IN = 4
const READS_MOST = 5

interface Tab extends Mounted {
  readonly number: number
  readonly file: TabFile
  /** What this tab has written since its last sync that worked, oldest first. */
  readonly unsaved: Map<string, number[]>
  /** A program has written or asked for a sync since the tab opened the volume. */
  hasAsked: boolean
  /** Since this tab was here last, somebody else has changed a byte of a root record. */
  isTouched: boolean
  /** Somebody else has saved something that this tab has not seen. */
  isOvertaken: boolean
  /** Each file as it was when the tab opened the volume, or when it saved something. */
  seen: ReadonlyMap<string, number>
}

const fails = (check: string, cause: string, detail = ""): never => {
  throw new Wrong({ check, cause, detail })
}
/** The new volume cannot be opened, and nothing was saved in it. That is known, and nothing can come after it. */
class NewVolumeLost extends Error {}

function valueOf(store: SharedStore, path: string): number {
  const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (h < 0) return h
  const into = new Uint8Array(PAGE)
  store.read(h, into, 0)
  const more = store.read(h, new Uint8Array(PAGE), PAGE)
  store.close(h)
  if (more !== 0) fails(TurnCheck.SAVED, "a file is longer than it was written", path)
  if (into.some((byte) => byte !== into[0]))
    fails(TurnCheck.SAVED, "a file has bytes of two writes", path)
  return into[0]!
}
const valuesOf = (store: SharedStore): ReadonlyMap<string, number> =>
  new Map(PATHS.map((path) => [path, valueOf(store, path)]))

/**
 * Tabs take turns with one volume. The disk takes any part of a root record, ends open files and loses its power. What a
 * sync called saved has to be there for whoever opens the volume next.
 */
class Turns {
  private readonly file: SharedFile
  private readonly tabs: (Tab | undefined)[] = Array.from({ length: TABS }, () => undefined)
  private saved: ReadonlyMap<string, number> = new Map(PATHS.map((path) => [path, NOT_THERE]))
  /** A sync has been answered in this volume, or a page that was left has heard that all is saved. */
  private hasSaved = false
  /** What tabs that are gone had written and never saved. It may be there. */
  private readonly loose = new Map<string, number[]>()
  /**
   * Whoever finds a new volume writes its first two records, also without being asked: the second one comes with the commit
   * that makes the empty root directory. So a volume is new until both places have had a whole record.
   */
  private isNew = true
  /** Tabs that only looked and have written a root record all the same. */
  private readonly lookers: number[] = []
  constructor(
    private readonly input: TurnsInput,
    private readonly referee: Referee,
  ) {
    this.file = new SharedFile(input, referee)
    this.file.onRoot = (number) => this.noteRoot(number)
  }

  play(): void {
    for (const turn of this.input.turns) this.turn(turn)
  }
  private turn({ tab: number, steps, leaves, isCut }: TabTurn): void {
    const tab = this.open(number)
    for (const step of steps) if (!tab.file.isLost) this.act(tab, step)
    this.file.disarm()
    if (!tab.file.isLost) this.leave(tab, leaves)
    if (!tab.hasAsked && !this.isNew) this.referee.sometimes(TurnWitness.ONLY_LOOKED)
    this.referee.checked(TurnCheck.LOOKS)
    if (this.lookers.length > 0)
      fails(
        TurnCheck.LOOKS,
        "a tab that only looked has written a root record",
        `tab ${this.lookers[0]}`,
      )
    this.isNew &&= !this.hasBothRoots()
    this.look(this.mount(this.file.crashed()))
    if (isCut) this.cutPower()
  }
  private noteRoot(number: number): void {
    if (this.tabs[number]?.hasAsked === false && !this.isNew) this.lookers.push(number)
    for (const tab of this.tabs) if (tab && tab.number !== number) tab.isTouched = true
  }

  /** A volume that does not open says so when it is opened. */
  private hasBothRoots(): boolean {
    try {
      return readRoots(this.file.medium).length === 2
    } catch (error) {
      if (error instanceof VolumeError) return false
      throw error
    }
  }

  // ---- What the tabs do ----

  private mount(file: DiskFile): Mounted {
    this.referee.checked(TurnCheck.OPENS)
    try {
      return mounted(file, SIZES)
    } catch (error) {
      if (error instanceof HandleLost || !(error instanceof VolumeError)) throw error
      if (error.trouble === Trouble.FOREIGN && !this.hasSaved) throw new NewVolumeLost()
      return fails(TurnCheck.OPENS, "a volume does not open", error.message)
    }
  }
  private open(number: number): Tab {
    const back = this.tabs[number]
    if (back && this.comesBack(back)) return back
    if (back) this.end(back)
    const file = new TabFile(this.file, number)
    const { store, disk } = this.mount(file)
    file.log = disk.log
    const tab: Tab = {
      number,
      store,
      disk,
      file,
      unsaved: new Map(),
      hasAsked: false,
      isTouched: false,
      isOvertaken: false,
      seen: valuesOf(store),
    }
    store.onSync = () => this.commit(tab)
    if (this.input.isGrowing) disk.checkpointAt = 0
    this.tabs[number] = tab
    this.referee.note(`${number} opens it`)
    this.look(tab)
    return tab
  }
  private comesBack(tab: Tab): boolean {
    const { number, file, isOvertaken, isTouched } = tab
    const isMine = this.ask(tab)
    const found = isMine ? "still mine" : "somebody else was here"
    this.referee.note(`${number} comes back: ${found}`)
    this.referee.checked(isMine ? TurnCheck.OVER : TurnCheck.OWN)
    if (isMine && isOvertaken)
      fails(TurnCheck.OVER, "a tab goes on over what another one has saved")
    if (!isMine && !isTouched && file.torn.size === 0)
      fails(TurnCheck.OWN, "a tab gives up a volume that nobody else has touched")
    tab.isTouched = false
    this.referee.sometimes(isMine ? TurnWitness.WENT_ON : TurnWitness.STOPPED)
    return isMine
  }
  /** As the disk Worker does it: when the file ends in the middle, all of it again. */
  private ask({ disk, file }: Tab): boolean {
    for (let look = 0; look < LOOKS_MOST; look++) {
      const isLast = look === LOOKS_MOST - 1
      const mayEnd = !isLast && this.referee.pick(ENDS_ONE_IN) === ENDS_ONE_IN - 1
      this.file.endAfterReads(mayEnd ? this.referee.pick(READS_MOST) : Infinity)
      file.isLost = false
      try {
        const isMine = disk.isStillMine()
        this.file.endAfterReads(Infinity)
        return isMine
      } catch (error) {
        if (!(error instanceof HandleLost)) throw error
      }
    }
    throw new Error("the last look cannot end")
  }

  private act(tab: Tab, step: TabStep): void {
    this.file.arm(step.mishap)
    this.doIt(tab, step)
    // The same tab opens it again.
    if (tab.file.isLost && step.opensAgain && !this.comesBack(tab)) this.end(tab)
  }
  private doIt(tab: Tab, step: TabStep): void {
    switch (step.act) {
      case TabAct.MAKE_ROOM:
        return tab.disk.putDown()
      case TabAct.STEPS:
        for (let left = step.steps; left > 0 && tab.disk.step(); left--);
        return
      case TabAct.WRITE:
        this.write(tab, step)
        break
      case TabAct.SYNC:
        break
    }
    if (!tab.file.isLost) this.sync(tab)
  }
  private write(tab: Tab, { path, value }: TabStep): void {
    const { number, store, unsaved, file } = tab
    tab.hasAsked = true
    const note = (made: number): void =>
      void unsaved.set(path, (unsaved.get(path) ?? []).concat(made))
    try {
      const isNew = valueOf(store, path) === NOT_THERE
      const h = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, MODE)
      if (h < 0) return
      if (isNew) note(EMPTY)
      if (store.write(h, new Uint8Array(PAGE).fill(value), 0) === PAGE) note(value)
      store.close(h)
      this.referee.note(`${number} writes ${path}=${value}`)
    } catch (error) {
      if (!(error instanceof HandleLost) || !file.isLost) throw error
    }
  }
  /** Nobody gets an answer as long as the file has ended. */
  private commit({ store, disk, file }: Tab): number {
    disk.save(true)
    return file.isLost ? -Errno.IO : disk.answer(Atomics.load(store.w, Head.SYNC_WANT))
  }
  private sync(tab: Tab): void {
    tab.hasAsked = true
    const answer = tab.store.sync()
    this.referee.note(`${tab.number} syncs: ${answer}`)
    if (answer === 0) this.keep(tab)
  }
  private leave(tab: Tab, leaves: Leaves): void {
    if (leaves === Leaves.NOT) return
    if (leaves === Leaves.SYNCED) return this.sync(tab)
    // As the disk Worker does it before it closes the file. The page hears that all is saved, and that is about its own changes.
    tab.disk.save()
    const isDone = !tab.file.isLost && isSaved(tab.store.w)
    this.referee.note(`${tab.number} leaves, ${isDone ? "all saved" : "not all saved"}`)
    if (isDone && tab.unsaved.size > 0) this.keep(tab)
  }
  /** Whatever this tab sees now has to stay. But first it has to be what was saved before, or was written since. */
  private keep(tab: Tab): void {
    this.look(tab)
    this.hasSaved = true
    this.file.disarm()
    const saved = valuesOf(tab.store)
    // What this tab wrote can have been on the disk for long, so that others have opened the volume with it.
    const hasMissed = ({ seen }: Tab): boolean =>
      PATHS.some((path) => seen.get(path) !== saved.get(path))
    const others = this.tabs.filter((one) => one !== undefined && one !== tab)
    if (tab.unsaved.size > 0) for (const one of others.filter(hasMissed)) one.isOvertaken = true
    this.saved = saved
    tab.seen = saved
    tab.unsaved.clear()
    this.loose.clear()
  }
  /** Its mount is over. Its next turn opens the volume anew. */
  private end(tab: Tab): void {
    this.forget(tab)
    this.tabs[tab.number] = undefined
    tab.file.isLost = true
  }
  private forget({ unsaved }: Tab): void {
    for (const [path, made] of unsaved)
      this.loose.set(path, (this.loose.get(path) ?? []).concat(made))
  }

  // ---- What has to be true ----

  /** Each file as it was saved last, or as somebody has written it since. */
  private look({ store, disk }: Mounted): void {
    this.referee.checked(TurnCheck.SAVED)
    for (const [path, saved] of this.saved) {
      const now = valueOf(store, path)
      const made = this.tabs
        .flatMap((tab) => tab?.unsaved.get(path) ?? [])
        .concat(this.loose.get(path) ?? [])
      if (now !== saved && !made.includes(now))
        fails(
          TurnCheck.SAVED,
          "a saved file is not as it was",
          `${path} is ${now}, saved was ${saved}`,
        )
    }
    this.referee.checked(TurnCheck.WHOLE)
    const [bad] = checkDisk(store, disk)
    if (bad !== undefined)
      fails(TurnCheck.WHOLE, "the volume's own check finds something", String(bad))
  }
  private cutPower(): void {
    this.referee.note("the power is cut")
    this.file.medium = this.file.crashed()
    this.isNew = !this.hasBothRoots()
    for (const tab of this.tabs) if (tab) this.forget(tab)
    this.tabs.fill(undefined)
  }
}

export function play(input: TurnsInput, referee: Referee): Finding | undefined {
  return findingOf(() => {
    try {
      new Turns(input, referee).play()
    } catch (error) {
      if (!(error instanceof NewVolumeLost)) throw error
      referee.sometimes(Known.FIRST_RECORD_CUT)
    }
  })
}
