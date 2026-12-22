import { StorageChange } from "../../../../vfs/ownership/page-lifecycle.ts"
import { PresenceWait } from "../../../../vfs/ownership/presence.ts"
import { VfsErrorCode } from "../../../../vfs/shared/error-code.ts"
import { StorageRules } from "../../opfs/storage-rules.ts"
import type * as ioProgram from "../../opfs/io-program.ts"
import type * as kernelProgram from "../../opfs/kernel-worker-program.ts"
import {
  Engine,
  StorageCall,
  TICKS_PER_MS,
  type Actor,
  type Program,
  type StorageStep,
  type StorageWatch,
  type World,
} from "../../simulator.ts"
import type { PageSetup } from "../page-program.ts"
import type { Tab } from "../tab.ts"
import { TabsSite, type SiteOptions, type TabPrograms } from "../tabs-site.ts"
import { leadsAcrossClear } from "../known-defects.ts"
import { WORKSPACE_LOCK } from "../presence-rules.ts"
import { Journal } from "./journal.ts"
import type * as storageProgram from "./storage-page-program.ts"

export const SharedStorageRule = {
  /** A page goes on with its files only if no other page has changed them meanwhile. */
  UNCHANGED: "tabs-storage.resumes-only-unchanged-files",
  /** A page that goes on has the same kernel, with all that was in its memory. */
  SAME_BOOT: "tabs-storage.resumes-the-same-boot",
  /** Whoever leads next finds what the filesystem promised to keep. */
  CONTENT: "tabs-storage.saved-entries-last",
  /** Once nothing goes wrong any more, whoever leads can save and read. */
  WORKS: "tabs-storage.a-settled-leader-can-save",
} as const

export const SharedStorageWitness = {
  /** Another page took the workspace over while this one was hidden. */
  SUPERSEDED: "tabs-storage.superseded-while-hidden",
  /** A page saved while it was parked, and the entry was kept once it came back. */
  HELD_SAVE: "tabs-storage.save-waited-for-the-page",
  /** A page lost track of its kernel, and another could use the workspace once its tab was closed. */
  RECOVERED: "tabs-storage.usable-once-a-lost-page-is-closed",
} as const

export interface StoragePrograms {
  readonly page: Program<typeof storageProgram>
  readonly kernel: Program<typeof kernelProgram>
  readonly io: Program<typeof ioProgram>
}

type StoragePage = typeof storageProgram

/** How long after a Worker is gone the browser frees each file it held. */
const UNLOCK_MS = [0, 5, 900]
const SAVE_MS = 30_000
/** What a page says that cannot tell any more whether a Worker of it is gone. */
const LOST_TRACK = ["exit is unproven", "OPFS I/O worker failed"]
/** How long the user looks at a tab that lost its workspace before closing it. */
const GIVE_UP_MS = 3_000
/** How often the user looks. No more tabs than this are ever open. */
const GIVE_UPS = 6

/** What the site's files go through. The site hears of it, but only once it is there. */
class FileWatch implements StorageWatch {
  site: StorageSite | undefined

  asked(step: StorageStep): void {
    this.site?.asked(step)
  }

  fate(): undefined {
    return undefined
  }
}

/** Pages that share a workspace on the site's own storage, through the shipped filesystem. */
export class StorageSite extends TabsSite {
  private readonly storageRules = new StorageRules(this.world, this.browser)
  private readonly journal = new Journal()
  /** Pages whose files another page has changed since they opened them. */
  private readonly superseded = new Set<Tab>()
  /** Which of the site's files each page opened last: a clear gives the site new ones. */
  private readonly filesOf = new Map<Actor, number>()
  /** The kernel each page had when it let go of its files. */
  private readonly parked = new Map<Tab, Actor | undefined>()
  /** How often each page has let go of its files. */
  private readonly parks = new Map<Tab, number>()

  /** The Workers that ran in each page when WebKit suspended it. */
  private readonly cutOff = new Map<Tab, readonly Actor[]>()
  /** The user closed a tab that kept the workspace and could not use it. */
  private recovers = false

  constructor(
    world: World,
    private readonly own: StoragePrograms,
    options: Pick<SiteOptions, "engine" | "led">,
  ) {
    const watch = new FileWatch()
    const site: { current?: StorageSite } = {}
    super(world, own as unknown as TabPrograms, {
      ...options,
      browser: {
        storage: watch,
        lockLetGo: (lock, client) => site.current?.storageRules.lockLetGo(lock, client),
        unlockDelay: (client, path) => site.current!.unlocks(client, path),
      },
    })
    watch.site = this
    site.current = this
  }

  private unlocks(client: string, path: string): number {
    this.storageRules.workerGone(client, path)
    return this.one("unlock", UNLOCK_MS) * TICKS_PER_MS
  }

  asked(step: StorageStep): void {
    this.storageRules.asked(step)
    const client = this.browser.pageOf(step.client)
    if (step.call === StorageCall.OPEN) this.filesOf.set(client, this.browser.origin.filesVersion)
    if (step.call !== StorageCall.WRITE) return
    const files = this.filesOf.get(client)
    for (const tab of this.live) {
      const page = tab.page as Actor
      if (page !== client && this.filesOf.get(page) === files) this.superseded.add(tab)
    }
  }

  protected override froze(tab: Tab): void {
    if (this.options.engine !== Engine.WEBKIT) return
    this.cutOff.set(tab, this.workersOf(tab))
  }

  private workersOf(tab: Tab): readonly Actor[] {
    return this.browser.workersOf(tab.page as Actor).filter((worker) => worker.alive)
  }

  /**
   * WebKit takes every lock from a page that it suspends, and so the ones that prove that its Workers
   * run. The page can never tell again whether those are gone. It gives its filesystem up and lets
   * them be, and one may keep the workspace until the user closes the tab.
   */
  private lostTrackOf(tab: Tab): readonly Actor[] {
    return this.cutOff.get(tab)?.filter((worker) => worker.alive) ?? []
  }

  /** Every Worker the page still has is one it lost track of. */
  override mayKeepWorkers(tab: Tab): boolean {
    return this.lostTrackOf(tab).length === this.workersOf(tab).length
  }

  protected override endsWith(tab: Tab, error: Error | undefined): boolean {
    if (!error) return false
    const isLostTrack = LOST_TRACK.some((text) => error.message.includes(text))
    if (isLostTrack && this.lostTrackOf(tab).length > 0) return true
    const { code } = error as { code?: unknown }
    // The browser keeps a new page from the files that the other one has open.
    if (code === VfsErrorCode.StorageHandoffTimeout) return this.live.some(leadsAcrossClear)
    // A clear between two steps of one open: in Chromium nobody can use the site's files after it.
    return code === VfsErrorCode.StorageRestartRequired && this.browser.origin.opfs.originBroken
  }

  /**
   * Now and then the user closes each tab that keeps the workspace and cannot use it. The next one
   * like that may have waited for the workspace all along, and gets it only then.
   */
  override calmDown(): void {
    super.calmDown()
    for (let look = 1; look <= GIVE_UPS; look += 1)
      this.world.schedule("give up", look * GIVE_UP_MS * TICKS_PER_MS, () => this.closeStranded())
  }

  private closeStranded(): void {
    for (const tab of this.live) {
      if (tab.leads || !this.keepsOthersOut(tab)) continue
      this.recovers = true
      this.close(tab)
    }
  }

  /** By the lock its lost Worker holds, or since a new page waits for that Worker to end. */
  private keepsOthersOut(tab: Tab): boolean {
    const lost = this.lostTrackOf(tab)
    if (lost.length === 0) return false
    const keeper = this.browser.holderOf(WORKSPACE_LOCK, tab.page.name)
    const isAwaited = this.live.some(({ state }) => state.wait === PresenceWait.OldPage)
    return isAwaited || lost.some(({ name }) => name === keeper)
  }

  override clearSiteData(): void {
    super.clearSiteData()
    this.storageRules.cleared()
    this.journal.cleared()
  }

  protected override setup(tab: Tab): PageSetup {
    const page = tab.page as Actor
    const kernel = () =>
      this.browser.startWorker(page, `${page.id}-kernel`, this.own.kernel, (program, scope) => {
        program.installVfsKernelWorker(scope as unknown as MessagePort)
      })
    const opfsIo = () =>
      this.browser.startWorker(page, `${page.id}-io`, this.own.io, (program, scope) =>
        program.installOpfsIoWorker(scope as unknown as MessagePort),
      ) as unknown as Worker
    return {
      ...super.setup(tab),
      storage: {
        kernel: () => {
          const worker = kernel()
          tab.startedKernel({ actor: this.browser.workersOf(page).at(-1)! })
          return worker as unknown as Worker
        },
        opfsIo,
        opened: () => {
          // Until now the files were those of whoever had them before.
          this.superseded.delete(tab)
          void this.load(tab)
        },
      },
    }
  }

  protected override storageChanged(tab: Tab, change: StorageChange): void {
    if (change === StorageChange.Parked) {
      this.parked.set(tab, tab.kernel?.actor)
      this.parks.set(tab, (this.parks.get(tab) ?? 0) + 1)
    }
    if (change === StorageChange.Ended) {
      const wasParked = this.parked.delete(tab)
      if (wasParked && this.superseded.has(tab))
        this.world.sometimes(SharedStorageWitness.SUPERSEDED)
    }
    if (change !== StorageChange.Resumed) return
    const isUnchanged = !this.superseded.has(tab)
    const cause = "a page went on with files that another page had changed"
    this.world.always(SharedStorageRule.UNCHANGED, isUnchanged, cause, tab.describe())
    void this.checkBoot(tab)
  }

  private async checkBoot(tab: Tab): Promise<void> {
    const before = this.parked.get(tab)
    this.parked.delete(tab)
    const kept = await this.tryIn(tab, "kept-boot", (program) => program.keptBoot())
    if (kept === undefined || before === undefined) return
    const isSame = kept && before === tab.kernel?.actor
    const cause = "a page went on with another boot of its kernel"
    this.world.always(SharedStorageRule.SAME_BOOT, isSame, cause, tab.describe())
  }

  /** Run `task` in the tab's page. Undefined if the page goes first, or its files do. */
  private async tryIn<T>(
    tab: Tab,
    label: string,
    task: (program: StoragePage) => Promise<T>,
  ): Promise<T | undefined> {
    const failed = Symbol(label)
    const answer = await this.ask(tab, label, (program) =>
      task(program as unknown as StoragePage).catch((error: unknown) => {
        this.world.note({ failed: label, error: String(error) })
        return failed
      }),
    )
    return answer === failed ? undefined : (answer as T | undefined)
  }

  /** The page of `tab` saves the next entry. Whether the filesystem promised to keep it. */
  async save(tab: Tab): Promise<boolean> {
    const entry = this.journal.next()
    const wasParked = this.parked.has(tab)
    const before = this.parks.get(tab)
    let isPromised = false
    await this.tryIn(tab, "save", (program) =>
      program.save(entry, () => {
        isPromised = true
        if (!tab.outdated) this.journal.promised(entry)
      }),
    )
    this.journal.over(entry)
    const waited = wasParked || this.parks.get(tab) !== before
    if (isPromised && waited) this.world.sometimes(SharedStorageWitness.HELD_SAVE)
    return isPromised
  }

  /** The page of `tab` reads the last entry. Whether it could. */
  async load(tab: Tab): Promise<boolean> {
    const since = this.journal.now()
    const found = await this.tryIn(tab, "load", (program) => program.load())
    if (found === undefined) return false
    // A page whose files are gone may still answer with what it remembers.
    if (tab.outdated || this.superseded.has(tab)) return true
    const mismatch = this.journal.mismatch(found, since)
    const cause = "a page reads something else than was saved"
    this.world.always(SharedStorageRule.CONTENT, !mismatch, cause, mismatch)
    return true
  }

  /** Whoever leads now has to be able to use the workspace. */
  async checkWorks(): Promise<void> {
    const leader = this.live.find((tab) => tab.leads && tab.visible)
    // An old page that has the new files open keeps them from this one.
    if (!leader || this.live.some(leadsAcrossClear)) return
    const work = async () => (await this.save(leader)) && this.load(leader)
    const isDone = await this.world.within("use the workspace", SAVE_MS, work())
    const cause = "the page that leads cannot use its workspace"
    this.world.always(SharedStorageRule.WORKS, isDone, cause, leader.describe())
    if (isDone && this.recovers) this.world.sometimes(SharedStorageWitness.RECOVERED)
  }
}
