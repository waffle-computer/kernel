import type { Actor } from "../actor.ts"
import type { Tick } from "../events.ts"
import type { BrowserGlobals } from "../globals.ts"
import type { ChannelPeer } from "../origin/channels.ts"
import type { FakeLocks } from "../origin/locks.ts"
import { OpfsClient } from "../origin/opfs-handles.ts"
import { Origin } from "../origin/origin.ts"
import { OriginPage } from "../origin/page.ts"
import { OriginTaskKind, type OriginTasks } from "../origin/tasks.ts"
import type { SimMessagePort } from "../ports.ts"
import type { Program } from "../program.ts"
import type { World } from "../world.ts"
import { broadcastChannelFor, documentGlobals } from "./page.ts"
import { ClientStorage, type StorageWatch } from "./storage.ts"
import { SimWorker } from "./worker.ts"

/** Whose behavior the browser has, where engines differ. */
export const Engine = {
  CHROMIUM: "chromium",
  FIREFOX: "firefox",
  WEBKIT: "webkit",
} as const
export type Engine = (typeof Engine)[keyof typeof Engine]

export interface BrowserOptions {
  readonly engine?: Engine
  readonly storage?: StorageWatch
  /** An `ifAvailable` request of `client` found the lock with `other`, which holds it or waits for it. */
  readonly lockUnavailable?: (lock: string, client: string, other: string) => void
  /** `client` is done with a lock it held. Hears of it before anybody else can get the lock. */
  readonly lockLetGo?: (lock: string, client: string) => void
  /** How long after a client is gone the browser frees the file at `path` that it held. */
  readonly unlockDelay?: (client: string, path: string) => Tick
  /** How long a terminated Worker still has its locks and files. It runs none of its code meanwhile. */
  readonly stopDelay?: (client: string) => Tick
}

/** A file that a client opened and that nobody else can open or remove yet. */
export interface HeldFile {
  readonly path: string
  /** The client's name. It may be gone, and the browser about to free the file. */
  readonly client: string
  readonly alive: boolean
}

/** A page or a Worker, as the browser knows it. */
interface Client {
  readonly actor: Actor
  /** The page that started this Worker, or the page itself. */
  readonly owner: Actor
  /** The lock manager it got when it started. Clearing the site's data may give later ones another. */
  readonly locks: FakeLocks
  readonly files: OpfsClient
  /** Its `navigator.storage`, once it has its globals. */
  storage?: ClientStorage
  readonly peer: ChannelPeer
  /** Only a page has one. */
  readonly page: OriginPage | undefined
  readonly workers: Actor[]
}

/** A script of the site that no actor runs. */
const OUTSIDER = "outsider"

/** What WebKit raises for a second sync handle on a file. The other engines say what the model does. */
function webkitContention(): DOMException {
  return new DOMException("The object is in an invalid state.", "InvalidStateError")
}

/**
 * Connects the models of `origin/` to a world: every page and Worker is a client with its own lock
 * client ID and its own handle on the site's files, and everything that crosses between a client and the
 * browser is an event of its own. A client that dies leaves its locks and its files to the browser,
 * which frees each in a later event.
 */
export class Browser implements OriginTasks {
  readonly origin: Origin
  private readonly clients = new Map<string, Client>()
  /** Files of clients that are gone. */
  private readonly unfreed = new Set<HeldFile>()
  /** Workers whose code runs no more, though their threads are not gone yet. */
  private readonly stopping = new Set<Actor>()
  private readonly engine: Engine

  constructor(
    private readonly world: World,
    private readonly options: BrowserOptions = {},
  ) {
    this.engine = options.engine ?? Engine.CHROMIUM
    const contentionError = this.engine === Engine.WEBKIT ? webkitContention : undefined
    this.origin = new Origin(this, contentionError ? { contentionError } : {})
    this.watchLocks()
  }

  openPage<Exports>(id: string, program: Program<Exports>): Actor<Exports> {
    return this.start(id, program, new OriginPage())
  }

  /**
   * What `new Worker()` does in `owner`'s code. `start` runs in the Worker once its program has, with
   * the port that stands for its global scope.
   */
  startWorker<Exports>(
    owner: Actor,
    id: string,
    program: Program<Exports>,
    start: (exports: Exports, scope: SimMessagePort) => void,
  ): SimWorker {
    owner.enter("Worker")
    const worker = this.start(id, program, undefined, owner)
    this.client(owner).workers.push(worker as Actor)
    const [near, scope] = this.world.channels.connect(owner, worker)
    worker.post({
      kind: "worker-start",
      queue: worker.callQueue,
      run: () => start(worker.program, scope),
    })
    return new SimWorker(owner, near, () => this.terminate(worker as Actor))
  }

  /** End `actor` as a crash or a closed tab does, and every Worker it started soon after. */
  kill(actor: Actor): void {
    if (!actor.alive) return
    this.world.kill(actor)
    this.bury(this.client(actor))
  }

  /** End `actor` in the middle of its own event. */
  cut(actor: Actor): void {
    this.world.cut(actor)
    this.bury(this.client(actor))
  }

  /**
   * Suspend a page and its Workers. WebKit also takes the page's locks away, and leaves its Workers
   * theirs.
   */
  freeze(page: Actor): void {
    const client = this.client(page)
    for (const actor of client.workers.concat(page)) this.world.freeze(actor)
    if (this.engine !== Engine.WEBKIT) return
    this.relay(page.name, () => client.locks.suspend(page.name)(), OriginTaskKind.LockCall)
  }

  thaw(page: Actor): void {
    for (const actor of this.client(page).workers.concat(page))
      if (!this.stopping.has(actor)) this.world.thaw(actor)
  }

  /** Tell a page of something the user did, such as `(page) => page.setVisibility("hidden")`. */
  tellPage(actor: Actor, change: (page: OriginPage) => void): void {
    const { page } = this.client(actor)
    if (!page) throw new Error(`${actor.name} is no page`)
    actor.post({
      kind: "page-event",
      queue: `page:${actor.name}`,
      delay: this.world.transit(),
      run: () => change(page),
    })
  }

  /** Clear the site's data under its open pages, the way the engine does. */
  clearSiteData(): void {
    this.world.note({ clear: this.engine })
    if (this.engine !== Engine.CHROMIUM) return this.origin.clearKeepingLocks()
    this.origin.clearSiteData()
    this.watchLocks()
  }

  /**
   * WebKit's networking process ends and another takes its place. Every message channel that pages
   * and Workers have made is dead, and nobody hears of that. Files that were open are closed, and
   * storage handles from before are invalid. Locks, broadcast channels, and what a page and its
   * Worker post to each other directly go on.
   */
  restartNetworkProcess(): void {
    if (this.engine !== Engine.WEBKIT) return
    this.world.note({ restarted: "network process" })
    this.world.channels.severMade()
    for (const { storage } of this.clients.values()) storage?.restartProcess()
  }

  /**
   * Another script of the site takes every lock of `actor` whose name contains `part`, and never
   * lets go. Answers whether there was one.
   */
  stealLocks(actor: Actor, part: string): boolean {
    const { locks } = this.client(actor)
    const names = locks.heldNames().filter((name) => name.includes(part))
    const own = names.filter((name) => locks.holder(name) === actor.name)
    const forGood = () => new Promise(() => {})
    for (const name of own)
      void locks.as(OUTSIDER, () => locks.request(name, { steal: true }, forGood))
    return own.length > 0
  }

  /** Whether the browser still counts anything as `actor`'s: a lock, a request or a file. */
  holding(actor: Actor): boolean {
    const { locks, files } = this.client(actor)
    return locks.entries(actor.name) > 0 || files.holding
  }

  /** The page behind the client called `name`: itself, or the one that started the Worker. */
  pageOf(name: string): Actor {
    return this.named(name).owner
  }

  /** Every Worker that `page` ever started. */
  workersOf(page: Actor): readonly Actor[] {
    return this.client(page).workers
  }

  /** Whether a Worker has outlived its page: until its thread ends it may be given a lock. */
  get hasOrphans(): boolean {
    return Array.from(this.clients.values()).some(
      ({ actor, owner, locks }) => !owner.alive && (actor.alive || locks.entries(actor.name) > 0),
    )
  }

  /**
   * Whether `client` and its page got the same lock manager. In Chromium a Worker from after a clear
   * and a page from before it did not.
   */
  sharesLocks(client: string): boolean {
    const { owner, locks } = this.named(client)
    return this.client(owner).locks === locks
  }

  /** Who holds `lock` in the lock manager that `client` got. */
  holderOf(lock: string, client: string): string | undefined {
    return this.named(client).locks.holder(lock)
  }

  /** Every file that is held now. */
  heldFiles(): readonly HeldFile[] {
    const open = Array.from(this.clients.values()).flatMap(({ actor, files }) =>
      files.paths.map((path) => ({ path, client: actor.name, alive: actor.alive })),
    )
    return open.concat(Array.from(this.unfreed))
  }

  post(client: string, task: () => void, why: OriginTaskKind): void {
    if (client === OUTSIDER) return void this.world.perform({ kind: why, queue: client, run: task })
    const { actor } = this.named(client)
    const queue = why === OriginTaskKind.Message ? `channels:${client}` : `locks:${client}`
    actor.post({ kind: why, queue, delay: this.world.transit(), run: task })
  }

  relay(client: string, task: () => void, why: OriginTaskKind): void {
    // A lock's grant and any other news of it reach the client in the order they happened.
    if (why === OriginTaskKind.LockReply) return this.post(client, task, why)
    this.world.perform({
      kind: why,
      // The browser has one queue for what all clients ask of its locks, so a request made before
      // another client hears of it also comes first. Messages of different clients cross apart.
      queue: why === OriginTaskKind.Broadcast ? `${why}:${client}` : why,
      detail: client,
      delay: this.world.transit(),
      run: task,
    })
  }

  private start<Exports>(
    id: string,
    program: Program<Exports>,
    page: OriginPage | undefined,
    owner?: Actor,
  ): Actor<Exports> {
    return this.world.spawn(id, program, (actor) => {
      const client: Client = {
        actor: actor as Actor,
        owner: owner ?? (actor as Actor),
        locks: this.origin.locks,
        files: new OpfsClient(actor.name),
        peer: peerOf(actor as Actor),
        page,
        workers: [],
      }
      this.clients.set(actor.name, client)
      return this.globalsOf(client)
    })
  }

  private globalsOf(client: Client): BrowserGlobals {
    const { actor, peer, page } = client
    const storage = new ClientStorage({
      actor,
      files: client.files,
      root: this.origin.opfs,
      watch: this.options.storage ?? {},
      perform: (work) => this.world.perform(work),
      die: () => this.die(actor),
      orphaned: () => this.freeFiles(client),
    })
    client.storage = storage
    return {
      navigator: { locks: lockManagerOf(client), storage: storage.manager },
      BroadcastChannel: broadcastChannelFor(actor, peer, this.origin.channels),
      ...(page ? { ...documentGlobals(page), localStorage: this.origin.localStorage } : {}),
    }
  }

  private watchLocks(): void {
    this.origin.locks.onUnavailable = this.options.lockUnavailable
    this.origin.locks.onLetGo = this.options.lockLetGo
  }

  private client(actor: Actor): Client {
    return this.named(actor.name)
  }

  private named(name: string): Client {
    const client = this.clients.get(name)
    if (!client) throw new Error(`${name} is no client of this browser`)
    return client
  }

  /** A storage step ended the client: in its own event, or in the browser's. */
  private die(actor: Actor): void {
    if (!actor.alive) return
    if (this.world.running === actor) this.cut(actor)
    else this.kill(actor)
  }

  /** The Worker's code stops at the end of its task, and its thread some time later. */
  private terminate(worker: Actor): void {
    const queue = `terminate:${worker.name}`
    const stop = { kind: "terminate", queue, detail: worker.name }
    this.world.perform({
      ...stop,
      delay: this.world.transit(),
      run: () => {
        if (!worker.alive) return
        this.stopping.add(worker)
        this.world.freeze(worker)
        const delay = this.options.stopDelay?.(worker.name) ?? this.world.transit()
        this.world.perform({ ...stop, kind: "worker-exit", delay, run: () => this.exit(worker) })
      },
    })
  }

  private exit(worker: Actor): void {
    this.stopping.delete(worker)
    this.kill(worker)
  }

  /** What a dead client leaves behind goes in later events, each on its own. */
  private bury(client: Client): void {
    const { actor, locks, peer, workers } = client
    this.origin.channels.drop(peer)
    this.relay(actor.name, () => locks.exit(actor.name), OriginTaskKind.LockCall)
    this.freeFiles(client)
    for (const worker of workers) if (worker.alive) this.terminate(worker)
  }

  private freeFiles({ actor, files }: Client): void {
    for (const { path, free } of files.stop()) {
      const file: HeldFile = { path, client: actor.name, alive: false }
      this.unfreed.add(file)
      this.world.perform({
        kind: OriginTaskKind.Unlock,
        queue: `unlock:${actor.name}:${path}`,
        detail: { client: actor.name, path },
        delay: this.options.unlockDelay?.(actor.name, path) ?? this.world.transit(),
        run: () => {
          this.unfreed.delete(file)
          free()
        },
      })
    }
  }
}

function peerOf(actor: Actor): ChannelPeer {
  return {
    name: actor.name,
    get suspended() {
      return actor.frozen
    },
    get closed() {
      return !actor.alive
    },
  }
}

function lockManagerOf({ actor, locks }: Client): Pick<LockManager, "request" | "query"> {
  const manager = locks.manager(actor.name)
  return {
    query: () => {
      actor.enter("navigator.locks.query")
      return manager.query()
    },
    request: ((...args: Parameters<LockManager["request"]>) => {
      actor.enter("navigator.locks.request")
      return manager.request(...args)
    }) as LockManager["request"],
  }
}
