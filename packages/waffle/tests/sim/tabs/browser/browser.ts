/** One browser with one site: the pages of the site, their Workers, and what all of them share. */
import {
  type Actor,
  type BrowserGlobals,
  type FakeLocks,
  OpfsClient,
  Origin,
  OriginTaskKind,
  type Program,
  TICKS_PER_MS,
  type World,
} from "../../engine.ts"
import { type TimeOf, TIMES_MS } from "../times.ts"
import { SiteDatabases } from "./databases.ts"
import { storageOf } from "./files.ts"
import { FirefoxStorage } from "./firefox.ts"
import { PageWindow } from "./window.ts"

/** What sets the browsers apart here. */
export const Engine = {
  /**
   * After a clear of the site's data, the locks are other ones for each page and Worker that had not asked for any. A request for
   * a lock that is taken back doesn't let those behind it through.
   */
  Chromium: "chromium",
  /**
   * As Chromium can clear, too: the locks are the same for everybody, and a disk Worker that is ended with a file from before open never
   * comes back from closing it. So it is never gone, whatever becomes of its page. Seen in 159 and 161.
   */
  StuckChromium: "stuck-chromium",
  /** A clear closes all files and leaves the locks alone. A page that is stopped loses its locks, and its Workers keep theirs. */
  WebKit: "webkit",
  /**
   * A clear ends the connections to the databases first. Then the browser waits until each page and Worker has closed its files, and only
   * then deletes everything at once. The locks stay, and a folder from before the clear counts as the same one. All of it is in
   * its source, and the locks were seen in 162. This is Firefox on a desktop, where a hidden page goes on like any other. On Android it
   * suspends such a page, which isn't played.
   */
  Firefox: "firefox",
} as const
export type Engine = (typeof Engine)[keyof typeof Engine]
export const isChromium = (engine: Engine): boolean =>
  engine === Engine.Chromium || engine === Engine.StuckChromium

/** So often a page that stands still looks whether it can go on. */
const STAND_LOOK_MS = 1

/** A page or a Worker, with what the browser has for it. */
interface Client {
  readonly actor: Actor
  readonly files: OpfsClient
  /**
   * The site's locks as it has them. Its first `request` or `query` settles which: after a clear, one that had asked before
   * keeps the old ones, and one that had not gets the new ones. Seen in Chromium 159.0.8154.6.
   */
  readonly locks: FakeLocks
  /** The same, settled from now on. */
  readonly bind: () => FakeLocks
  /** Set while it sleeps in the middle of a task: what the browser has for it, which it hears only once it is awake. */
  missed: (() => void)[] | undefined
}
interface Standing {
  readonly mustWait: () => boolean
  readonly since: number
  readonly until: number
}
interface Peer {
  readonly name: string
  readonly suspended: boolean
  readonly closed: boolean
}
export interface Page<Exports = unknown> extends Client {
  readonly actor: Actor<Exports>
  readonly window: PageWindow
  readonly databases: Pick<IDBFactory, "open" | "databases">
  /** The page as the site's channels know it. */
  readonly peer: Peer
  readonly workers: Worker[]
  /** The browser has stopped it, with its Workers. */
  isStopped: boolean
  /** One long task keeps it busy. Its Workers go on. */
  isBusy: boolean
  /** Set while it stands still, as a page does that is left: whether it still has to. */
  standing: Standing | undefined
  /** Tells the page which of its requests for locks went when it was stopped. */
  tellDropped: (() => void) | undefined
}
export interface Worker extends Client {
  /** The page has ended it, or has itself ended. */
  isEnding: boolean
  /** The site's data was cleared while it had a file open. */
  hasOldFile: boolean
  /** It never does anything any more, and has all its locks for good. See `Engine.StuckChromium`. */
  isStuck: boolean
  /** When that was, and when the browser was done with it, in ms. */
  endingAt: number
  goneAt: number
}
export interface PageOptions {
  readonly isHidden: boolean
  readonly reportError: (error: unknown) => void
}
/** What a Worker does with the site's own file. */
export interface FileNews {
  opened(client: string): void
  closed(client: string): void
  /** It has asked in vain, because the site's files are broken. `isByChance`: no page can help it. */
  refused(client: string, isByChance: boolean): void
  /** Its question for a file from before a clear has deleted what others made after it. `isInTime`: as for `Reach.breaks`. */
  deletes(client: string, isInTime: boolean): void
  writes(client: string, bytes: Uint8Array, before: Uint8Array): void
  /** It takes the lock away from whoever has it, before that happens. */
  steals(client: string, lock: string): void
  /** Firefox refuses it an answer about the folder or a file because of a clear. Often it gives no error for that. */
  refusesAnswer(client: string, error: DOMException | undefined): void
  /** A page or a Worker knows now which sign the site has. */
  readsSign(client: string): void
  /** It asks who has which lock, of all locks. */
  asksForAll(client: string): void
}

export class Browser {
  readonly origin: Origin
  private readonly databases: SiteDatabases
  private readonly firefox: FirefoxStorage | undefined
  private readonly clients = new Map<string, Client>()
  private readonly workers: Worker[] = []
  /**
   * Chromium refuses the site's files to everybody until it is started again or the site is cleared once more, and no page can help
   * it: the question that broke them was asked before the site's data went.
   */
  private isBrokenByChance = false

  constructor(
    private readonly world: World,
    readonly engine: Engine,
    private readonly news: FileNews,
  ) {
    if (engine === Engine.Firefox) this.firefox = new FirefoxStorage(world)
    this.databases = new SiteDatabases(
      (client, run) => this.post(client, run, "database"),
      this.firefox,
      (client) => news.readsSign(client),
    )
    this.origin = new Origin({
      post: (client, run, why) => this.post(client, run, why),
    })
    this.setUpLocks()
  }
  private setUpLocks(): void {
    this.origin.locks.looksAfterWithdrawal = !isChromium(this.engine)
  }
  private pause(name: TimeOf): number {
    const values = TIMES_MS[name]
    return values[this.world.pick(name, values.length)]! * TICKS_PER_MS
  }
  /** Only answers of the same kind, `why`, come in their order. */
  private post(client: string, run: () => void, why: string): void {
    const to = this.clients.get(client)!
    const { actor } = to
    if (!actor.alive) return
    const hear = (): void => {
      // It can be asleep again. In Firefox a file that closes then would let the clear go on too early.
      if (to.missed) to.missed.push(this.firefox ? hear : run)
      else run()
    }
    const queue = `browser:${client} ${why}`
    actor.post({ kind: "browser", queue, delay: actor.transit(), run: hear })
  }
  /** The Worker waits in the middle of a task, or goes on with it. */
  sleeps(worker: Worker, isAsleep: boolean): void {
    if (isAsleep) return void (worker.missed = [])
    const missed = worker.missed ?? []
    worker.missed = undefined
    const { actor } = worker
    for (const run of missed)
      actor.post({ kind: "browser", queue: `missed:${actor.name}`, delay: 0, run })
  }
  /** Nobody waits for what the browser does to another client. */
  private later(kind: string, { actor }: Client, delay: number, run: () => void): void {
    this.world.perform({ kind, queue: `world:${kind} ${actor.name}`, delay, run })
  }
  private clientOf(actor: Actor): Client {
    const { origin } = this
    let bound: FakeLocks | undefined
    const client: Client = {
      actor,
      missed: undefined,
      files: new OpfsClient(actor.name),
      get locks(): FakeLocks {
        return bound ?? origin.locks
      },
      bind: (): FakeLocks => (bound ??= origin.locks),
    }
    this.clients.set(actor.name, client)
    return client
  }
  private fileAnswer(files: OpfsClient): Promise<void> {
    const post = (run: () => void): void => this.post(files.name, run, "file")
    const refused = (error?: DOMException): void => this.news.refusesAnswer(files.name, error)
    return this.firefox?.askFiles(files, post, refused) ?? new Promise(post)
  }
  private navigatorOf({ actor, files, bind }: Client): object {
    const { origin } = this
    const { name } = actor
    return {
      locks: {
        // It says how things were when it was asked. By the time the client hears that, they can be different.
        query: async () => {
          this.news.asksForAll(name)
          const answer = await bind().manager(name).query()
          await new Promise<void>((resolve) => this.post(name, resolve, OriginTaskKind.Grant))
          return answer
        },
        request: (...given: Parameters<LockManager["request"]>) => {
          const [lock, options] = given
          if (typeof options === "object" && options.steal) this.news.steals(name, lock)
          return bind()
            .manager(name)
            .request(...given)
        },
      },
      storage: storageOf({
        origin,
        client: files,
        isFirefox: this.firefox !== undefined,
        answer: () => this.fileAnswer(files),
        lacks: (error) => this.news.refusesAnswer(name, error),
        breaks: (isInTime) => {
          this.world.note({ breaks: name, isInTime })
          this.isBrokenByChance = isInTime
        },
        deletes: (isInTime) => {
          this.world.note({ deletes: name, isInTime })
          this.news.deletes(name, isInTime)
        },
        refused: () => {
          this.world.note({ refused: name })
          this.news.refused(name, this.isBrokenByChance)
        },
        opened: () => this.news.opened(name),
        closed: () => this.news.closed(name),
        writes: (bytes, before) => this.news.writes(name, bytes, before),
      }),
    }
  }

  /** `reportError`: hears of what the page's code tells nobody else. */
  openPage<Exports>(
    id: string,
    program: Program<Exports>,
    { isHidden, reportError }: PageOptions,
  ): Page<Exports> {
    const window = new PageWindow(isHidden)
    let page: Page<Exports> | undefined
    const actor = this.world.spawn(id, program, (actor) => {
      const client = this.clientOf(actor as Actor)
      const made: Page<Exports> = Object.assign(client, {
        actor,
        window,
        databases: this.databases.factoryOf(actor.name),
        peer: { name: actor.name, suspended: false, closed: false },
        workers: [],
        isStopped: false,
        isBusy: false,
        standing: undefined,
        tellDropped: undefined,
      })
      page = made
      return { ...this.pageGlobals(made), reportError }
    })
    return page ?? this.never(actor.name)
  }
  private never(name: string): never {
    throw new Error(`${name} has no globals`)
  }
  private pageGlobals(page: Page): BrowserGlobals {
    const { channels } = this.origin
    const { peer } = page
    class BroadcastChannel {
      onmessage: ((event: { readonly data: unknown }) => void) | undefined
      private readonly channel
      constructor(topic: string) {
        this.channel = channels.open(peer, topic, (data) => this.onmessage?.({ data }))
      }
      postMessage(message: unknown): void {
        this.channel.post(message)
      }
      close(): void {
        this.channel.close()
      }
    }
    const standStill = (mustWait: () => boolean, limitMs: number): void => {
      const since = this.world.now
      page.standing = { mustWait, since, until: since + limitMs * TICKS_PER_MS }
      this.world.freeze(page.actor)
    }
    return {
      ...page.window.globals(),
      BroadcastChannel,
      navigator: { ...this.navigatorOf(page), standStill },
    }
  }
  /** How many channels the page has open. */
  channelsOf({ peer }: Page): number {
    return this.origin.channels.openChannels(peer)
  }

  startWorker<Exports>(
    page: Page,
    id: string,
    program: Program<Exports>,
  ): Worker & { readonly actor: Actor<Exports> } {
    let client: Client | undefined
    const actor = this.world.spawn(id, program, (actor) => {
      client = this.clientOf(actor as Actor)
      return {
        navigator: this.navigatorOf(client),
        indexedDB: this.databases.factoryOf(actor.name),
      }
    })
    const worker = Object.assign(client ?? this.never(actor.name), {
      actor,
      isEnding: false,
      hasOldFile: false,
      isStuck: false,
      endingAt: Infinity,
      goneAt: Infinity,
    })
    page.workers.push(worker)
    this.workers.push(worker)
    return worker
  }
  /** It goes on for a moment. */
  endWorker(worker: Worker): void {
    if (worker.isEnding) return
    worker.isEnding = true
    worker.endingAt = this.world.now / TICKS_PER_MS
    this.later("worker ends", worker, this.pause("stop"), () => {
      const isStuck =
        this.engine === Engine.StuckChromium && worker.hasOldFile && worker.files.holding
      if (isStuck) return this.stick(worker)
      this.killWorker(worker)
    })
  }
  /** The browser ends it at once, as when it needs its memory. */
  killWorker(worker: Worker): void {
    const now = this.world.now / TICKS_PER_MS
    worker.isEnding = true
    worker.endingAt = Math.min(worker.endingAt, now)
    worker.goneAt = Math.min(worker.goneAt, now)
    this.drop(worker)
  }
  private drop(client: Client): void {
    const { actor, files, locks } = client
    if (!actor.alive) return
    this.world.kill(actor)
    locks.exit(actor.name)
    const held = files.stop()
    let left = held.length
    if (left === 0) return this.firefox?.released(files)
    for (const { free } of held) {
      this.later(OriginTaskKind.Unlock, client, this.pause("unlock"), () => {
        free()
        if (--left === 0) this.firefox?.released(files)
      })
    }
  }
  killPage(page: Page): void {
    if (!page.actor.alive) return
    this.origin.channels.drop(page.peer)
    this.drop(page)
    for (const worker of page.workers) this.endWorker(worker)
  }

  /** Resolves when it may go on, with how long it has stood, in ms. */
  async letStand(page: Page): Promise<number> {
    const { standing } = page
    if (!standing) return 0
    while (standing.mustWait() && this.world.now < standing.until) await this.wait(page)
    page.standing = undefined
    if (!page.isStopped && !page.isBusy) this.world.thaw(page.actor)
    return (this.world.now - standing.since) / TICKS_PER_MS
  }
  private wait(page: Page): Promise<void> {
    return new Promise((resolve) =>
      this.later("stands", page, STAND_LOOK_MS * TICKS_PER_MS, resolve),
    )
  }
  stop(page: Page): void {
    if (page.isStopped || !page.actor.alive) return
    page.isStopped = true
    this.world.freeze(page.actor)
    for (const { actor } of page.workers) if (actor.alive) this.world.freeze(actor)
    if (this.engine === Engine.WebKit) page.tellDropped = page.locks.suspend(page.actor.name)
  }
  goOn(page: Page): void {
    if (!page.isStopped || !page.actor.alive) return
    page.isStopped = false
    if (!page.isBusy) this.world.thaw(page.actor)
    for (const { actor, isStuck } of page.workers)
      if (actor.alive && !isStuck) this.world.thaw(actor)
    const { tellDropped } = page
    page.tellDropped = undefined
    if (tellDropped) this.post(page.actor.name, tellDropped, OriginTaskKind.Grant)
  }
  setBusy(page: Page, isBusy: boolean): void {
    page.isBusy = isBusy
    if (isBusy) this.world.freeze(page.actor)
    else if (!page.isStopped && !page.standing) this.world.thaw(page.actor)
  }

  /** It has begun to clear the site's data. Pages can hear of that before the files are gone. */
  get isClearing(): boolean {
    return this.databases.isClearing
  }
  /** The browser gives a sign first. `onGone`: the files are gone now. */
  clear(onGone: () => void): void {
    if (this.databases.isClearing) return
    this.databases.beginClear()
    const finish = (): void =>
      this.world.schedule("clear", this.pause("clear"), () => {
        this.clearFiles()
        onGone()
        this.databases.endClear()
        this.firefox?.end()
      })
    if (!this.firefox) return finish()
    this.firefox.begin(
      (client, run) => this.post(client, run, "close files"),
      (client) => this.news.closed(client),
      finish,
    )
  }
  private stick(worker: Worker): void {
    if (!worker.actor.alive) return
    worker.isStuck = true
    this.world.freeze(worker.actor)
  }
  private clearFiles(): void {
    // With the old files goes whatever was wrong with them.
    this.isBrokenByChance = false
    if (this.engine === Engine.Chromium) {
      this.origin.clearSiteData()
      return this.setUpLocks()
    }
    if (this.firefox) return this.origin.clearKeepingLocks()
    if (this.engine === Engine.StuckChromium) {
      for (const worker of this.workers) worker.hasOldFile ||= worker.files.holding
      return this.origin.clearKeepingLocks()
    }
    this.origin.opfs.clearAndSever()
    this.origin.filesVersion++
  }
}
