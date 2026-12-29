/** What a page has of its browser, for a system that runs without one. */
import { spyOn } from "bun:test"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import type { DiskSetup, LookForDisk } from "../../../kernel/page/disk-messages.ts"
import type { WorkerSetup } from "../../../kernel/worker/join.ts"
import type { Locks } from "../../../store/disk/web-locks.ts"
import { FakeLocks } from "../../../../../tools/waffle-sim/origin/locks.ts"
import { buildOf, Core } from "../core/builds.ts"
import { coreFile } from "../core/files.ts"

/** The model of a browser's locks that all tests share, and what a test sees of them. */
export class PlayedLocks implements Locks {
  /** Those of the page that is played now. Its Workers have the same ones. */
  static ofPage: Locks | undefined
  private readonly all = new FakeLocks()
  /** The names of those that somebody has now. */
  readonly held = new Set<string>()
  /** A browser may need a moment before it gives a lock. */
  constructor(private readonly slowMs = 0) {
    PlayedLocks.ofPage = this
  }
  request<T>(
    name: string,
    options: LockOptions,
    use: (lock: Lock | null) => T,
  ): Promise<Awaited<T>> {
    const given = async (lock: Lock | null): Promise<Awaited<T>> => {
      if (this.slowMs > 0) await Bun.sleep(this.slowMs)
      if (!lock) return await use(lock)
      this.held.add(name)
      try {
        return await use(lock)
      } finally {
        this.held.delete(name)
      }
    }
    return this.all.request(name, options, given) as Promise<Awaited<T>>
  }
}

/** What `performance.now` says. It stands still until a test puts it forward, so that no test depends on how fast it runs. */
export class PlayedClock {
  now = 0
  /** How often somebody has looked at it. */
  looks = 0
  private readonly spy = spyOn(performance, "now").mockImplementation(() => {
    this.looks++
    return this.now
  })
  end(): void {
    this.spy.mockRestore()
  }
}

/** Says nothing, unless a test speaks for it. It has its Web Lock from when it hears its name until it ends. */
export class PlayedWorker extends EventTarget {
  isEnded = false
  /** What the page has asked it. */
  readonly asked: { readonly id: number; readonly op: string }[] = []
  private readonly life = Promise.withResolvers<void>()
  onmessage: ((event: Pick<MessageEvent, "data">) => void) | null = null
  onerror: ((event: Pick<ErrorEvent, "message">) => void) | null = null
  postMessage(message?: unknown): void {
    const { setup, id, op } = (message ?? {}) as {
      setup?: Pick<WorkerSetup, "lockName">
      id?: number
      op?: string
    }
    if (setup) void PlayedLocks.ofPage?.request(setup.lockName, {}, () => this.life.promise)
    if (id !== undefined && op !== undefined) this.asked.push({ id, op })
  }
  terminate(): void {
    this.isEnded = true
    this.vanish()
  }
  /** The browser ends it, and tells nobody. */
  vanish(): void {
    this.life.resolve()
  }
}

/** What a page gets, and no test build. */
const fileOfCore = buildOf(Core.RUST, coreFile)

/** The site has the files of the core, and `answer` is what comes for everything else. Answers how to end that. */
export function playSite(answer: () => Promise<Response>): () => void {
  const played = async (address: unknown): Promise<Response> => {
    const file = String(address).split("/").at(-1)!
    return file.endsWith(".wasm") ? new Response(await fileOfCore(file)) : answer()
  }
  const fetches = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(played, { preconnect: () => {} }),
  )
  return () => fetches.mockRestore()
}
/** A saved volume can announce the disk lock before it sends the tables. */
export async function diskSetup(
  worker: PlayedWorker & { readonly told: unknown[] },
  locks: Locks,
  life: Promise<void>,
): Promise<DiskSetup> {
  while (!worker.told.length) await Bun.sleep(1)
  const message = worker.told[0] as LookForDisk | DiskSetup
  if ("look" in message) {
    worker.told.shift()
    void locks.request(lifeLock(message.look), {}, () => {
      worker.dispatchEvent(new MessageEvent("message", { data: { waiting: true } }))
      return life
    })
    while (!worker.told.length) await Bun.sleep(1)
    return worker.told[0] as DiskSetup
  }
  void locks.request(lifeLock(message.life), {}, () => life)
  return message
}

/** The site has no programs. Answers how to end that. */
export const playNoPrograms = (): (() => void) =>
  playSite(async () => Response.json({ programs: [] }))

/** Longer than the test's hang cap. The test delivers the deadline when the command has reached the step it needs. */
export const DEADLINE_MS = 98_765

export function playDeadline<T>(spawn: () => T) {
  const timers = spyOn(globalThis, "setTimeout")
  try {
    const command = spawn()
    const timeout = timers.mock.calls.find(([, ms]) => ms === DEADLINE_MS)?.[0]
    const expire = (): void => {
      if (typeof timeout !== "function") throw new Error("the command has no deadline")
      timeout()
    }
    return { command, expire }
  } finally {
    timers.mockRestore()
  }
}
