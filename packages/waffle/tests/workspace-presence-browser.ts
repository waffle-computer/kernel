import type { SharedFilesystemOptions } from "../browser/shared-fs-state.js"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { VfsError, type VfsErrorCode } from "../vfs/runtime-error.js"
import {
  joinWorkspace,
  PresenceRole,
  type PresenceWait,
  shareTerminal,
  workspaces,
  type LeaderLease,
  type PresenceStartup,
  type PresenceState,
  type RemoteTerminal,
  type RuntimeView,
  type SharedTerminal,
  type WorkspacePresence,
} from "../workspaces.js"
import { RESERVE_BYTES } from "../vfs/diskfs/commit/space-reserve.js"
import { DISKFS_OPFS_RESERVE, findStorageRoot } from "../vfs/diskfs/opfs-layout.js"
import { OpfsMessage } from "../vfs/diskfs/opfs-messages.js"
import { nobodyRuns } from "../vfs/ownership/leader-liveness.js"
import { StorageParkPolicy } from "../vfs/ownership/page-lifecycle.js"
import { PagePresence, pagePresenceHost } from "../vfs/ownership/presence.js"
import { TERMINAL_RESET } from "../vfs/ownership/view-protocol.js"
import { FakeTerminal } from "./fixtures/fake-terminal.js"
import { PresenceInbox } from "./fixtures/presence-inbox.js"

/** One page's view of its presence, as the runner reads it. */
export interface PresenceSnapshot {
  readonly state: PresenceState
  /** Keep the typed error code when Playwright serializes the page's Error. */
  readonly errorCode: VfsErrorCode | undefined
  /** Runtimes this page started, in order. */
  readonly starts: number
  /** State changes this page heard since it joined. */
  readonly changes: number
  /** Whether the current leader lease has ended. */
  readonly leaseEnded: boolean
  /** The message of the error presence ended with. */
  readonly error: string | undefined
  /** The `here` messages delivered since this page joined a named root. */
  readonly answers: number
  /** The page follows a ready leader of a named root and has heard its storage is intact. */
  readonly followsIntact: boolean
  /** Every wait this page reported since it joined, in order. */
  readonly waits: readonly PresenceWait[]
}

/** What a page's view of its leader's terminal has shown. */
export interface MirrorSnapshot {
  /** Everything the view's terminals printed, across attachments. */
  readonly text: string
  /** Output chunks that began with `ESC c`: one per attach, and one per recovered stall. */
  readonly resets: number
}

export interface PresencePageApi {
  /** Create a workspace here and return its id. */
  create(name: string): Promise<string>
  /** Join the workspace; the page starts a persistent filesystem on it when it leads. */
  join(id: string): void
  /** Join the workspace of a named persistent root, which a start creates if it is missing. */
  joinNamed(name: string): void
  /** The same, for a page that never notices a clear, as one of an earlier version does not. */
  joinUnaware(name: string): void
  /** Park this page's runtime whenever the page is hidden, whatever the engine does by itself. */
  parkWhenHidden(): void
  /** Keep the next runtime's I/O Worker from opening any file until `letFilesOpen()`. */
  holdFiles(): void
  letFilesOpen(): void
  /** Hide or show the page as a tab switch does, which a headless browser never reports. */
  show(visible: boolean): void
  /**
   * Keep this page's main thread busy for `totalMs` in tasks of `taskMs`, as a page running heavy
   * scripts is, so it answers messages late.
   */
  busy(totalMs: number, taskMs: number): void
  /**
   * Stall this page's main thread in one task until `url` answers, then show the page in that same
   * task, so it is visible before it hears anything said meanwhile.
   */
  stallThenShow(url: string): void
  /** Join with a window for `here` longer than any test, so only the lock query can end it. */
  joinPatiently(id: string): void
  /** The same, and without end for a page its locks do not show: only a past leader ends that. */
  joinReturning(id: string): void
  /** Resolves once no page holds the workspace's locks, or rejects after `timeoutMs`. */
  waitUntilFree(id: string, timeoutMs: number): Promise<void>
  /**
   * Resolves once the volume this page leads holds its whole space reserve, which it takes in the
   * background a while after it first saves a file, or rejects after `timeoutMs`.
   */
  waitForReserve(timeoutMs: number): Promise<void>
  /**
   * Resolves once this page settles in `role`, or rejects after `timeoutMs`: a leader once its
   * runtime is ready, a follower once its leader's runtime is (it waits on nothing).
   */
  waitForSettled(role: PresenceRole, timeoutMs: number): Promise<PresenceSnapshot>
  snapshot(): PresenceSnapshot
  /** Write a file durably through the runtime this page leads. */
  write(path: string, text: string): Promise<void>
  /** Keep writing files durably and removing them through this page's runtime, until it fails. */
  churn(): void
  /** Read a file through the runtime this page leads. */
  read(path: string): Promise<string>
  /** Print `text` on the terminal this page shares while it leads. */
  emit(text: string): void
  /** What followers typed into the terminal this page shares. */
  typed(): string
  /** What this page's view of its leader's terminal has shown. */
  mirror(): MirrorSnapshot
  /** Type into the leader's terminal through this page's view. */
  type(text: string): void
  /** Stop reading the view's output, so the leader sees this page fall behind. */
  pauseMirror(): void
  resumeMirror(): void
}

/** Files `churn()` writes at once, and their size: enough for the volume to open new extents. */
const CHURN_FILES = 4
const CHURN_BYTES = 1 << 20

/** A window for `here` no test outlives. */
const ENDLESS_MS = 600_000
let joined = ""
/** Whether `joined` names a persistent root instead of a catalog workspace. */
let named = false
let park: StorageParkPolicy | undefined
/** While set, a runtime's I/O Worker gets its port, and with it `OPEN`, once this settles. */
let filesHeld: PromiseWithResolvers<void> | undefined
let presence: WorkspacePresence | undefined
const started: SharedFilesystem[] = []
let changes = 0
const waits: PresenceWait[] = []
const inbox = new PresenceInbox()
let runtimeReady = false
/** A small scrollback, so a stall costs the leader little output to cause. */
const SCROLLBACK_BYTES = 4096
let terminal: FakeTerminal | undefined
let shared: SharedTerminal | undefined
let served: LeaderLease | undefined
const mirrored = {
  text: "",
  resets: 0,
  paused: false,
  resume: () => {},
  reading: undefined as RemoteTerminal | undefined,
  watching: undefined as RuntimeView | undefined,
}

/** The terminal this page shares while it leads, made the first time it leads. */
function leaderTerminal(): SharedTerminal {
  if (shared) return shared
  terminal = new FakeTerminal()
  shared = shareTerminal(terminal, { scrollbackBytes: SCROLLBACK_BYTES, title: "console" })
  const local = shared.local.output.getReader()
  void (async () => {
    while (!(await local.read()).done);
  })()
  return shared
}

/** Lead with a terminal shared with every follower, served again on each new lease. */
function serveFollowers(): void {
  const lease = presence?.lease
  if (!lease || lease === served) return
  served = lease
  const console = leaderTerminal()
  lease.serve(() => ({ terminals: [{ terminal: console, writable: true }] }))
}

/** Read the leader's terminal through this page's view, whichever attachment carries it. */
function watchView(): void {
  const view = presence?.view
  if (!view || view === mirrored.watching) return
  mirrored.watching = view
  view.onTerminalsChange = (terminals) => readMirror(terminals[0])
  readMirror(view.terminals[0])
}

const startsWithReset = (chunk: Uint8Array): boolean =>
  chunk[0] === TERMINAL_RESET[0] && chunk[1] === TERMINAL_RESET[1]

function readMirror(remote: RemoteTerminal | undefined): void {
  if (!remote || remote === mirrored.reading) return
  mirrored.reading = remote
  const reader = remote.output.getReader()
  const decoder = new TextDecoder()
  void (async () => {
    for (;;) {
      if (mirrored.paused) await new Promise<void>((resume) => (mirrored.resume = resume))
      const next = await reader.read()
      if (next.done) return
      if (startsWithReset(next.value)) mirrored.resets++
      mirrored.text += decoder.decode(next.value, { stream: true })
    }
  })()
}

/** An I/O Worker whose port arrives late, as when the page or the Worker is slow to run. */
class LateIoWorker extends Worker {
  constructor(private readonly held: Promise<void>) {
    super("/browser/opfs-io-worker.ts", { type: "module", name: "waffle-opfs-io" })
  }

  override postMessage(
    message: { readonly type?: string },
    transfer?: Transferable[] | StructuredSerializeOptions,
  ): void {
    const options = Array.isArray(transfer) ? { transfer } : transfer
    if (message.type !== OpfsMessage.ATTACH) return super.postMessage(message, options)
    void this.held.then(() => super.postMessage(message, options))
  }
}

async function start({ signal, onStartupStage }: PresenceStartup): Promise<SharedFilesystem> {
  const root: Pick<SharedFilesystemOptions, "mounts" | "storage" | "name"> = named
    ? { storage: "opfs", name: joined }
    : { mounts: [{ at: "/", type: "diskfs", workspace: joined }] }
  const filesystem = new SharedFilesystem(
    {
      ...root,
      worker: "/fs-worker.js",
      ...(filesHeld ? { opfsIo: () => new LateIoWorker(filesHeld!.promise) } : {}),
      workspaceOwnership: { onBusy: "wait", signal, park },
    },
    onStartupStage,
  )
  started.push(filesystem)
  runtimeReady = false
  try {
    await filesystem.ready()
    runtimeReady = true
  } catch (error) {
    await filesystem.dispose().catch(() => {})
    throw error
  }
  return filesystem
}

function current(): WorkspacePresence {
  if (!presence) throw new Error("This page has not joined a workspace")
  return presence
}

function settled(role: PresenceRole): boolean {
  const { state } = current()
  if (state.role !== role) return false
  if (role === PresenceRole.Leader) return runtimeReady
  return state.wait === undefined
}

function leading(): SharedFilesystem {
  const filesystem = started.at(-1)
  if (!filesystem || current().state.role !== PresenceRole.Leader)
    throw new Error("This page is not leading")
  return filesystem
}

/** The size of the reserve file of the volume this page joined: 0 while there is none. */
async function reserveBytes(): Promise<number> {
  try {
    const root = await findStorageRoot("The reserve cannot be read")
    if (!root) return 0
    const volumes = await root.openDisks(false)
    const volume = await volumes.getDirectoryHandle(joined)
    const reserve = await volume.getFileHandle(DISKFS_OPFS_RESERVE)
    return (await reserve.getFile()).size
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return 0
    throw error
  }
}

function take(id: string, membership: WorkspacePresence): void {
  joined = id
  presence = membership
  presence.onChange = (state) => {
    changes++
    if (state.wait) waits.push(state.wait)
    serveFollowers()
    watchView()
  }
}

const pageApi: PresencePageApi = {
  async create(name) {
    return (await workspaces.create({ name })).id
  },

  join(id) {
    take(id, joinWorkspace(id, { start }))
  },

  joinNamed(name) {
    named = true
    take(name, new PagePresence(name, { start }, inbox.observe(name, pagePresenceHost())))
  },

  joinUnaware(name) {
    named = true
    const host = pagePresenceHost()
    const lifecycle = Object.create(host.lifecycle, { checkStorage: { value: async () => false } })
    take(name, new PagePresence(name, { start }, { ...host, lifecycle }))
  },

  parkWhenHidden() {
    park = StorageParkPolicy.Hidden
  },

  holdFiles() {
    filesHeld = Promise.withResolvers()
  },

  letFilesOpen() {
    filesHeld?.resolve()
  },

  show(visible) {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (visible ? "visible" : "hidden"),
    })
    document.dispatchEvent(new Event("visibilitychange"))
  },

  busy(totalMs, taskMs) {
    const until = performance.now() + totalMs
    const task = () => {
      const end = performance.now() + taskMs
      while (performance.now() < end);
      if (performance.now() < until) setTimeout(task)
    }
    setTimeout(task)
  },

  stallThenShow(url) {
    const request = new XMLHttpRequest()
    request.open("GET", url, false)
    request.send()
    pageApi.show(true)
  },

  joinPatiently(id) {
    const host = { ...pagePresenceHost(), probeWindowMs: ENDLESS_MS }
    take(id, new PagePresence(id, { start }, host))
  },

  joinReturning(id) {
    const host = { ...pagePresenceHost(), probeWindowMs: ENDLESS_MS, quietWindowMs: ENDLESS_MS }
    take(id, new PagePresence(id, { start }, host))
  },

  async waitUntilFree(id, timeoutMs) {
    const deadline = performance.now() + timeoutMs
    while (!(await nobodyRuns(navigator.locks, id))) {
      if (performance.now() > deadline) throw new Error(`Workspace ${id} is still held`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  },

  async waitForReserve(timeoutMs) {
    const deadline = performance.now() + timeoutMs
    while ((await reserveBytes()) < RESERVE_BYTES) {
      if (performance.now() > deadline) throw new Error(`The volume ${joined} took no full reserve`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  },

  async waitForSettled(role, timeoutMs) {
    const deadline = performance.now() + timeoutMs
    while (!settled(role)) {
      if (performance.now() > deadline)
        throw new Error(
          `Waited for ${role}, still ${JSON.stringify(current().state)} ${current().state.error?.message ?? ""}`,
        )
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return pageApi.snapshot()
  },

  snapshot() {
    serveFollowers()
    watchView()
    const own = current()
    return {
      state: own.state,
      errorCode: own.state.error instanceof VfsError ? own.state.error.code : undefined,
      starts: started.length,
      changes,
      leaseEnded: own.lease?.signal.aborted ?? true,
      error: own.state.error?.message,
      answers: inbox.answers,
      followsIntact: inbox.followsIntact(own.state),
      waits: waits.slice(),
    }
  },

  async write(path, text) {
    await leading().writeFileDurable(path, new TextEncoder().encode(text))
  },

  churn() {
    const filesystem = leading()
    const bytes = new Uint8Array(CHURN_BYTES)
    const turn = async (file: number): Promise<void> => {
      const path = `/churn-${file % CHURN_FILES}`
      await filesystem.writeFileDurable(path, bytes)
      await filesystem.remove(path)
      return turn(file + 1)
    }
    for (let first = 0; first < CHURN_FILES; first++) turn(first).catch(() => {})
  },

  async read(path) {
    const bytes = await leading().readFile(path)
    if (!bytes) throw new Error(`${path} is missing`)
    return new TextDecoder().decode(bytes)
  },

  emit(text) {
    if (!terminal || current().state.role !== PresenceRole.Leader)
      throw new Error("This page does not lead with a terminal")
    terminal.emit(text)
  },

  typed() {
    return terminal?.typed ?? ""
  },

  mirror() {
    watchView()
    return { text: mirrored.text, resets: mirrored.resets }
  },

  type(text) {
    const remote = mirrored.reading
    if (!remote) throw new Error("This page views no terminal")
    const bytes = new TextEncoder().encode(text)
    if (remote.write(bytes) !== bytes.length) throw new Error("The view's input window is full")
  },

  pauseMirror() {
    mirrored.paused = true
  },

  resumeMirror() {
    mirrored.paused = false
    mirrored.resume()
  },
}

;(
  globalThis as unknown as { __waffleWorkspacePresence: PresencePageApi }
).__waffleWorkspacePresence = pageApi
