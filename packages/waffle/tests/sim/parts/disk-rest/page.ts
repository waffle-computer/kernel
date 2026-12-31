/** The page of the tab that has given its file away. It ends no program here, but puts right what a lost one has left. */
import { LostChanges } from "../../../../kernel/page/own/lost-changes.ts"
import { Undertaker } from "../../../../kernel/page/burial.ts"
import { Losses } from "../../../../kernel/tabs/unsaved.ts"
import { fileState, takeBack } from "../../../../store/disk/disk-hold.ts"
import { DISK_OWNER } from "../../../../kernel/tables/layout.ts"
import { FileState } from "../../../../kernel/tables/store.ts"
import { AT, storeWords } from "../../lock/tables.ts"
import type { Context } from "../../threads.ts"
import { pageFor } from "../tables.ts"
import type { Told } from "./disk.ts"
import { actorOf, diskOf, N, type RestPlan, writerOf } from "./plan.ts"

/** Longer than everybody together needs, also with the longest pauses. */
const LONG_MS = 1000
const LOOK_MS = 0.05
const VOLUME = "v"
const delay = (ms: number): Promise<void> => new Promise((resolve) => void setTimeout(resolve, ms))
function throws(error: unknown): never {
  throw error
}

/** Where the browser keeps notes for the next page. */
class Notes {
  private readonly all = new Map<string, string>()
  get length(): number {
    return this.all.size
  }
  get isEmpty(): boolean {
    return this.all.size === 0
  }
  key(index: number): string | null {
    return Array.from(this.all.keys())[index] ?? null
  }
  getItem(key: string): string | null {
    return this.all.get(key) ?? null
  }
  setItem(key: string, value: string): void {
    this.all.set(key, value)
  }
  removeItem(key: string): void {
    this.all.delete(key)
  }
}

export async function restAsPage(context: Context<RestPlan>): Promise<void> {
  const { plan, memories, note, post, receive, gone, isGone, terminate, beMainThread } = context
  beMainThread()
  const undertaker = new Undertaker(pageFor(context))
  const files = { w: storeWords(memories[0]!), at: AT }
  const [ofTab, ofPage] = [new Notes(), new Notes()] as const
  const losses = new Losses(ofTab, VOLUME)
  losses.begin(files)
  const lost = new LostChanges({
    files,
    found: { id: VOLUME, latest: 0n, isNew: false },
    volume: VOLUME,
    life: VOLUME,
    told: new AbortController().signal,
    onError: throws,
    storage: () => ofPage,
    hearNotes: () => {},
  })
  lost.started()

  const hear = ({ refusal }: Told): void => {
    note(N.HEARS)
    losses.hear(refusal)
    note(N.HEARD, Number(!ofTab.isEmpty))
  }
  receive((_, told) => {
    if (plan.hearsAfterMs === 0) hear(told as Told)
    else setTimeout(() => hear(told as Told), plan.hearsAfterMs)
  })
  const leave = (): void => {
    note(N.LEAVES)
    lost.leaveNote()
    note(N.LEFT, Number(!ofPage.isEmpty))
  }
  /** Before that the disk Worker would just keep the file. */
  const want = async (): Promise<void> => {
    await delay(plan.wantsAfterMs!)
    while (fileState(files.w) !== FileState.CLOSED) await delay(LOOK_MS)
    takeBack(files.w)
  }
  const bury = async (actor: number): Promise<void> => {
    await undertaker.find({ number: writerOf(actor), gone: gone(actor) })
    note(N.BURIED, actor)
  }
  const mortals = plan.ends.map((writer) => ({
    actor: actorOf(writer),
    done: bury(actorOf(writer)),
  }))
  if (plan.wantsAfterMs !== undefined) void want()
  if (plan.leavesAfterMs !== undefined) setTimeout(leave, plan.leavesAfterMs)
  // The start is over, so whatever they change counts.
  for (const writer of plan.writers.keys()) post(actorOf(writer), null)
  await delay(LONG_MS)
  await Promise.all(mortals.filter(({ actor }) => isGone(actor)).map(({ done }) => done))
  note(N.OVER, Number(!ofTab.isEmpty))
  lost.end()
  const disk = diskOf(plan)
  terminate(disk)
  await gone(disk)
  // It may have had the lock.
  await undertaker.loseDisk(DISK_OWNER)
}
