/**
 * What a page can say about itself when something hangs: which Workers it has started and what they answered, what waits for the
 * lock or for the disk, and who has which Web Lock. It looks from outside, so the runtime under test is as it ships.
 */
import { Files } from "../combined/files.ts"
import { Kernel } from "../combined/kernel/kernel.ts"
import { MAX_WORKERS } from "../combined/kernel/layout.ts"
import type { KernelLayout } from "../combined/kernel/memory.ts"
import { LockTaken, SharedLock } from "../files/src/shared/lock.ts"

const STEPS_MOST = 200
const SYSTEMS_MOST = 3
/** No Worker of the tests has this number. The one who only looks never takes the lock. */
const ONLOOKER = MAX_WORKERS - 2
const now = (): number => Math.round(performance.now())

const steps: string[] = []
/** How far a case has got, and when, in ms. */
export const step = (name: string): void => {
  if (steps.length < STEPS_MOST) steps.push(`${name} ${now()}`)
}
/** Another case begins. */
export const forget = (): void => void (steps.length = 0)

/** What the first message to a Worker tells about its system. The one of the disk Worker is this itself, the others have it in `setup`. */
interface Setup {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  readonly number?: number
  /** Only the disk Worker gets the volume's name, and the name of the lock that it holds as long as it lives. */
  readonly name?: string
  readonly life?: string
}
const systems: Setup[] = []
function setupIn(message: unknown): Setup | undefined {
  const { setup = message } = message as { setup?: unknown }
  return (setup as Partial<Setup>).memory ? (setup as Setup) : undefined
}
function meet(setup: Setup): void {
  if (systems.some(({ memory }) => memory === setup.memory)) return
  systems.push(setup)
  if (systems.length > SYSTEMS_MOST) systems.shift()
}
const fieldsOf = (message: unknown): string => Object.keys(message as object).join("+")

const PlainWorker = globalThis.Worker
class SeenWorker extends PlainWorker {
  private readonly title: string
  private isSetUp = false
  constructor(url: string | URL, options?: WorkerOptions) {
    super(url, options)
    this.title = String(url)
    step(`${this.title} made`)
    this.addEventListener("message", ({ data }) => step(`${this.title} answers ${fieldsOf(data)}`), { once: true })
    this.addEventListener("error", ({ message }) => step(`${this.title} fails: ${message}`))
  }
  override postMessage(message: unknown, options?: StructuredSerializeOptions | Transferable[]): void {
    const setup = this.isSetUp ? undefined : setupIn(message)
    if (setup) {
      this.isSetUp = true
      meet(setup)
      step(`${this.title} gets its setup${setup.number === undefined ? "" : ` as ${setup.number}`}`)
    }
    super.postMessage(message, options as StructuredSerializeOptions)
  }
  override terminate(): void {
    step(`${this.title} ended`)
    super.terminate()
  }
}
globalThis.Worker = SeenWorker

/** Work of the page that is not over, and how often it began. */
interface Wait {
  readonly what: string
  readonly from: number
  goes: number
  /** So many of them ended because the lock was taken. */
  taken: number
}
const waits = new Set<Wait>()
/** All of the page's work with files since the last look. */
export const tally = { works: 0, goes: 0, taken: 0, goesMost: 0 }
export const clearTally = (): void => void Object.assign(tally, { works: 0, goes: 0, taken: 0, goesMost: 0 })
function begin(what: string): Wait {
  const wait = { what, from: now(), goes: 0, taken: 0 }
  waits.add(wait)
  return wait
}
const { patient } = Files.prototype
Files.prototype.patient = async function (this: Files, work: () => number): Promise<number> {
  const wait = begin(String(work).slice(0, 80))
  try {
    return await patient.call(this, () => {
      wait.goes++
      try {
        return work()
      } catch (error) {
        if (error instanceof LockTaken) wait.taken++
        throw error
      }
    })
  } finally {
    waits.delete(wait)
    tally.works++
    tally.goes += wait.goes
    tally.taken += wait.taken
    tally.goesMost = Math.max(tally.goesMost, wait.goes)
  }
}
type WhenTaken = (change: () => unknown, limitMs?: number, isPointless?: () => boolean) => Promise<unknown>
const whenTaken = SharedLock.prototype.whenTaken as WhenTaken
SharedLock.prototype.whenTaken = async function (this: SharedLock, ...all: Parameters<WhenTaken>): Promise<unknown> {
  const wait = begin(`the lock, for ${String(all[0]).slice(0, 80)}`)
  try {
    return await whenTaken.apply(this, all)
  } finally {
    waits.delete(wait)
  }
} as typeof SharedLock.prototype.whenTaken

const diskLock = (life: string): string => `disk:${life}`
const volumeLock = (name: string): string => `volume:${name}`
/** A lock is free, or somebody has it, and so many wait for it. */
function stateOf({ held = [], pending = [] }: LockManagerSnapshot, name: string): string {
  const holder = held.find((lock) => lock.name === name)
  const waiting = pending.filter((lock) => lock.name === name).length
  return `${holder ? "held" : "free"}, ${waiting} wait`
}
/** For the driver, once a case takes too long. */
export async function whereabouts(): Promise<unknown> {
  const locks = await navigator.locks.query()
  return {
    now: now(),
    steps,
    waits: Array.from(waits),
    systems: systems.map(({ memory, at, name, life }) => ({
      volume: name && `${name}: ${stateOf(locks, volumeLock(name))}`,
      diskWorker: life && `its life lock: ${stateOf(locks, diskLock(life))}`,
      // Its first line says who has the lock of the tables.
      tables: new Kernel(memory, at, ONLOOKER).describe(),
    })),
    locks: { held: locks.held?.map(({ name }) => name), pending: locks.pending?.map(({ name }) => name) },
  }
}
