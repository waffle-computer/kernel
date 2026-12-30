import { PAGE } from "../../../../kernel/tables/store.ts"
import type { DiskFile } from "../../../../store/disk/disk-file.ts"
import { firstRoot, leadsToSame, readRoots, Root } from "../../../../store/disk/root.ts"
import { NotWritten, SEGMENT, SEGMENT_BLOCKS } from "../../../../store/disk/space.ts"
import { RootCheck, RootWitness } from "./checks.ts"
import { type Finding, findingOf, type Referee, Wrong } from "./referee.ts"
import { RootAct, type RootGame, type RootsInput, type RootStep } from "./roots-input.ts"

const ROOT_BYTES = 128
/** After so many flushes without a change every place counts as old. */
const MANY = 5
class Cut extends Error {}
const fails = (check: string, cause: string, detail = ""): never => {
  throw new Wrong({ check, cause, detail })
}

/** Nothing but the two places. All the rest is empty. */
class Places implements DiskFile {
  now: Uint8Array
  safe: Uint8Array
  /** The next write arrives up to here, and then throws. */
  end: number | undefined
  changes = 0
  /** Where the tab that is writing now has left a part of a record. */
  torn = new Set<number>()
  constructor(start: Uint8Array) {
    this.now = start.slice()
    this.safe = start.slice()
  }
  read(into: Uint8Array, { at }: { at: number }): number {
    if (at >= this.now.length) return into.length
    into.set(this.now.subarray(at, at + Math.min(into.length, this.now.length - at)))
    return into.length
  }
  write(from: Uint8Array, { at }: { at: number }): number {
    const part = this.end === undefined ? from : from.subarray(0, this.end)
    const hasChanged = part.some((byte, i) => byte !== this.now[at + i])
    if (hasChanged) this.changes++
    if (part.length === from.length) this.torn.delete(at)
    else if (hasChanged) this.torn.add(at)
    this.now.set(part, at)
    if (this.end === undefined) return from.length
    this.end = undefined
    throw new Cut("the write ended")
  }
  flush(): void {
    this.safe.set(this.now)
  }
  getSize(): number {
    return 2 * SEGMENT
  }
  truncate(): void {}
  close(): void {}
}
function volumeWith(commits: number): Uint8Array {
  const file = new Places(new Uint8Array(2 * PAGE))
  const root = new Root(file, firstRoot(SEGMENT_BLOCKS))
  for (let i = 0; i < commits; i++) {
    root.write(1)
    file.flush()
    root.flushed()
  }
  return file.now
}
/** To look at an empty file takes as long as a hundred steps, so each of these is made once. */
const starts = new Map<number, Uint8Array>()
const startWith = (commits: number): Uint8Array => starts.getOrInsertComputed(commits, volumeWith)

interface Tab {
  readonly root: Root
  isOurs: boolean
  isProven: boolean
  /** How many changes and saves there had been when this tab was here last. */
  changes: number
  saves: number
  readonly torn: Set<number>
}

/**
 * Tabs take turns with the two root records alone, in the order of calls that `disk.ts` has. Fast enough for several torn
 * records in a row to hit the only good one.
 */
class Records {
  private readonly file: Places
  private readonly tabs = new Map<number, Tab>()
  private current = -1
  /** How many flushes have covered a mark. */
  private saves = 0
  constructor(
    private readonly game: RootGame,
    private readonly referee: Referee,
  ) {
    this.file = new Places(startWith(game.commits))
  }
  play(): void {
    this.referee.note(`a volume with ${this.game.commits} commits`)
    for (const step of this.game.steps) this.step(step)
  }

  private mount(number: number): Tab {
    const { file } = this
    const [newest, older] = readRoots(file)
    const same = older && newest && leadsToSame(newest, older) ? older : undefined
    const root = new Root(file, newest!.slice(), newest, same)
    const { changes } = file
    const tab = { root, isOurs: false, isProven: false, changes, saves: this.saves }
    this.referee.note(`${number} opens it`)
    this.current = number
    const opened: Tab = { ...tab, torn: new Set() }
    this.tabs.set(number, opened)
    return opened
  }
  private open({ tab: number, stays }: RootStep): Tab {
    const tab = this.tabs.get(number)
    if (!tab) return this.mount(number)
    if (this.current === number && stays) return tab
    const isStill = tab.root.isStill()
    this.referee.note(`${number} comes back: ${isStill}`)
    this.referee.checked(isStill ? RootCheck.OVER : RootCheck.OWN)
    if (!isStill && this.file.changes === tab.changes && tab.torn.size === 0)
      fails(RootCheck.OWN, "a tab gives up places that nobody else has touched")
    if (isStill && this.saves !== tab.saves)
      fails(RootCheck.OVER, "a tab goes on over what another one has saved")
    this.current = number
    this.referee.sometimes(isStill ? RootWitness.WENT_ON : RootWitness.STOPPED)
    if (!isStill) return this.mount(number)
    tab.isProven = tab.isOurs = false
    return tab
  }
  private step(step: RootStep): void {
    const tab = this.open(step)
    this.file.torn = tab.torn
    try {
      this.act(tab, step)
    } catch (error) {
      if (!(error instanceof NotWritten)) throw error
      this.referee.note("the write ended there")
    }
    this.look(this.file.now, "now")
    tab.changes = this.file.changes
    tab.saves = this.saves
    this.lookAfterCuts()
  }
  private act(tab: Tab, { act, end }: RootStep): void {
    if (act === RootAct.PROVE) this.tearAt(end)
    this.prove(tab)
    this.file.end = undefined
    if (act === RootAct.REST) for (let i = 0; i < MANY; i++) this.flush(tab)
    if (act !== RootAct.COMMIT && act !== RootAct.TEAR) return
    this.referee.note("commits")
    if (act === RootAct.TEAR) this.tearAt(end)
    this.write(tab)
    this.file.end = undefined
    this.flush(tab)
  }
  private tearAt(end: number): void {
    this.referee.sometimes(RootWitness.TORN)
    this.referee.note(`the next record ends at ${end}`)
    this.file.end = end
  }
  private prove(tab: Tab): void {
    if (tab.isProven) return
    this.referee.note("proves")
    tab.root.repeat()
    this.flush(tab)
    tab.isProven = true
  }
  private flush(tab: Tab): void {
    this.lookAfterCuts()
    this.file.flush()
    tab.root.flushed()
    if (tab.isOurs) this.saves++
  }
  private write(tab: Tab): void {
    if (tab.isOurs) return tab.root.write(1)
    tab.root.claim(1)
    tab.isOurs = true
  }

  /** Whoever opens it now has to find a record. */
  private look(bytes: Uint8Array, when: string): void {
    const { now } = this.file
    this.file.now = bytes
    this.referee.checked(RootCheck.WHOLE)
    try {
      if (readRoots(this.file).length === 0) fails(RootCheck.WHOLE, "no root record is there", when)
    } catch (error) {
      if (error instanceof Wrong) throw error
      fails(RootCheck.WHOLE, "no root record is whole", `${(error as Error).message}, ${when}`)
    } finally {
      this.file.now = now
    }
  }
  /** Each of the places as it is now or as the last flush left it. */
  private lookAfterCuts(): void {
    const { now, safe } = this.file
    for (const place of [0, PAGE]) {
      const after = now.slice()
      after.set(safe.subarray(place, place + ROOT_BYTES), place)
      this.look(after, "after a power cut")
    }
  }
}

export function play({ games }: RootsInput, referee: Referee): Promise<Finding | undefined> {
  return findingOf(() => {
    for (const game of games) new Records(game, referee).play()
  })
}
