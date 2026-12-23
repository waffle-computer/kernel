/** How a runtime starts and ends in a real browser, and what is left of it. Each case has runtimes of its own, one after the other. */
import { pageSharedMemoryLedger } from "../../../../../memory/reservations.ts"
import { defaultSharedMemoryPlatform } from "../../../../../memory/platform.ts"
import { type PageView, Sight } from "../../../../../kernel/page/api/life/parking.ts"
import { waitOnPage } from "../../../../../kernel/events/page-waits.ts"
import { createRuntime, runtimeAvailability } from "../../../../../kernel/page/api/start.ts"
import { Runtime as QuickStart } from "../../../../../kernel/page/runtime.ts"
import type { Runtime, RuntimeOptions } from "../../../../../runtime.ts"
import { DASH, ENV, type PageCase, sleep, textOf } from "../case.ts"
import { codeOf, heldLocks, openBeside, sh, STARTED_MS } from "./in-page.ts"

const LOOK_MS = 10
const SETTLE_MS = 10_000
/** A wait that was ended stops its timer in the next turn. Shorter than any timer of the kernel that comes again. */
const TIMER_MS = 50
/** What a disk Worker's script must not find in a file that a test wants to be saved. */
const HANG = "please hang here"
const MACHINE_ID = "0123456789abcdef0123456789abcdef"
const TICKS = "/tmp/ticks"
const encoder = new TextEncoder()
const volumeLock = (volume: string): string => `volume:${volume}`

/** Counts the page's timers that are still to come. */
class Timers {
  private readonly running = new Map<number, number | undefined>()
  private readonly start = globalThis.setTimeout
  private readonly stop = globalThis.clearTimeout
  constructor() {
    const { running, start, stop } = this
    const count = (work: () => void, ms?: number): number => {
      const timer: number = Number(
        start(() => {
          running.delete(timer)
          work()
        }, ms),
      )
      running.set(timer, ms)
      return timer
    }
    globalThis.setTimeout = count as typeof setTimeout
    globalThis.clearTimeout = ((timer: number) => {
      running.delete(timer)
      stop(timer)
    }) as typeof clearTimeout
  }
  /** How long each of them was to take, in ms. */
  get pending(): readonly (number | undefined)[] {
    return Array.from(this.running.values())
  }
  /** A pause that isn't counted. */
  turn(ms: number): Promise<void> {
    const { start } = this
    return new Promise((resolve) => void start(resolve, ms))
  }
  end(): void {
    globalThis.setTimeout = this.start
    globalThis.clearTimeout = this.stop
  }
}
const reserved = (): number =>
  pageSharedMemoryLedger(defaultSharedMemoryPlatform).snapshot().reservedBytes
/** No connection is left when somebody can delete it at once. */
const isDatabaseFree = (): Promise<boolean> =>
  new Promise((resolve) => {
    const deleting = indexedDB.deleteDatabase("volume-sign")
    deleting.onsuccess = () => resolve(true)
    deleting.onblocked = deleting.onerror = () => resolve(false)
  })
/** Browsers end a Worker a moment after they were told to. */
async function until(
  isTrue: () => boolean | Promise<boolean>,
  limitMs = SETTLE_MS,
): Promise<boolean> {
  for (const end = performance.now() + limitMs; performance.now() < end; await sleep(LOOK_MS))
    if (await isTrue()) return true
  return false
}
/** What `work` leaves behind in the page. Nothing is right. */
async function leftBy(work: () => Promise<unknown>): Promise<Record<string, unknown>> {
  // The runtime before this one may still have Workers that end.
  await until(() => reserved() === 0)
  const timers = new Timers()
  try {
    await work()
    const left: Record<string, unknown> = {}
    if (timers.pending.length > 0) await timers.turn(TIMER_MS)
    if (timers.pending.length > 0) left.timers = timers.pending
    if (runtimeAvailability().state !== "free") left.page = runtimeAvailability().state
    if (!(await until(async () => (await heldLocks()).length === 0))) left.locks = await heldLocks()
    if (!(await until(() => reserved() === 0))) left.bytes = reserved()
    if (!(await isDatabaseFree())) left.database = "open"
    return left
  } finally {
    timers.end()
  }
}

type Created = Parameters<typeof createRuntime>
/** A page has one runtime at a time, so the one that every case gets has to go first. */
async function withRuntime<T>(
  options: RuntimeOptions,
  work: (runtime: Runtime) => Promise<T>,
  ...more: Created extends [unknown?, ...infer Rest] ? Rest : never
): Promise<T> {
  const runtime = createRuntime(options, ...more)
  try {
    return await work(runtime)
  } finally {
    await runtime.dispose()
  }
}
const inVolume = (name: string, more: RuntimeOptions = {}): RuntimeOptions => ({
  ...more,
  filesystem: { storage: "opfs", name, ...more.filesystem },
})
const nameOf = (error: unknown): string => (error instanceof Error ? error.name : String(error))
/** Somebody else has the volume until the answer is called. */
async function ownVolume(name: string): Promise<() => void> {
  const taken = Promise.withResolvers<() => void>()
  void navigator.locks.request(
    volumeLock(name),
    () => new Promise<void>((resolve) => taken.resolve(resolve)),
  )
  return taken.promise
}
/** The real disk Worker, but one that never comes back from writing a certain text. */
function hangingDisk(): Worker {
  const script = `
    import ${JSON.stringify(new URL("/disk-worker.js", location.href).href)}
    const { prototype } = FileSystemSyncAccessHandle
    const { write } = prototype
    prototype.write = function (from, options) {
      if (new TextDecoder().decode(from.slice()).includes(${JSON.stringify(HANG)}))
        for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
      return write.call(this, from, options)
    }`
  const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
  return new Worker(url, { type: "module" })
}
/** Its Workers are the ones in this folder, and it needs a program to compile. */
const QUICK = {
  programs: [],
  base: "/start/",
  shell: "../programs/dash",
  patience: { onBusy: "error", reloadGraceMs: 0, handoffTimeoutMs: 1000 },
} as const
/** The kernel's own Worker for programs. */
const programWorker = (): Worker => new Worker("/worker.js", { type: "module" })
const LOOP = ["-c", "while :; do :; done"]
/** As many programs as can run at a time. None of them ever ends or rests. */
const FULL_HOUSE = 8

/** Somebody who looks at the page, played by the test. */
class Eyes implements PageView {
  private listener: (sight: Sight) => void = () => {}
  isHidden = (): boolean => false
  isStoppedWhenHidden = (): boolean => true
  listen(listener: (sight: Sight) => void): () => void {
    this.listener = listener
    return () => (this.listener = () => {})
  }
  see(sight: Sight): void {
    this.listener(sight)
  }
}

export const lifeCases: readonly PageCase[] = [
  {
    name: "a start in memory tells its stages, and its end leaves nothing",
    right: ["opening ready", "hi\n", {}],
    async got(place) {
      await place.runtime.dispose()
      const stages: string[] = []
      let said = ""
      const options: RuntimeOptions = { onStartupStage: (stage) => void stages.push(stage) }
      const left = await leftBy(() =>
        withRuntime(options, async (runtime) => {
          said = await sh(runtime, "echo hi")
        }),
      )
      return [stages.join(" "), said, left]
    },
  },
  {
    name: "a volume is saved and free at the end, so that the next runtime can have it at once",
    right: [
      "opening lock-acquired storage-ready ready",
      "opening lock-acquired storage-ready ready",
      "kept\n",
      {},
    ],
    async got(place) {
      await place.runtime.dispose()
      const all: string[] = []
      const start = (work: (runtime: Runtime) => Promise<void>): Promise<void> => {
        const stages: string[] = []
        const onStartupStage = (stage: string): void => void stages.push(stage)
        return withRuntime(inVolume("life-kept", { onStartupStage }), work).finally(() =>
          all.push(stages.filter((stage) => stage !== "storage-handoff").join(" ")),
        )
      }
      let said = ""
      const left = await leftBy(async () => {
        await start(async (runtime) => void (await sh(runtime, "echo kept >/work/file")))
        await start(async (runtime) => void (said = await sh(runtime, "cat /work/file")))
      })
      return all.concat(said, left as never)
    },
  },
  {
    name: "a volume that somebody has is refused, or waited for",
    right: [
      "WORKSPACE_BUSY",
      "opening lock-waiting",
      "opening lock-waiting lock-acquired storage-ready ready",
    ],
    async got(place) {
      await place.runtime.dispose()
      const giveBack = await ownVolume("life-taken")
      const refused = await withRuntime(inVolume("life-taken"), ({ filesystem }) =>
        codeOf(filesystem.ready()),
      )
      const stages: string[] = []
      const options = inVolume("life-taken", {
        workspaceOwnership: { onBusy: "wait" },
        onStartupStage: (stage) => void stages.push(stage),
      })
      return withRuntime(options, async ({ filesystem }) => {
        await until(() => stages.includes("lock-waiting"))
        const before = stages.join(" ")
        giveBack()
        await filesystem.ready()
        return [refused, before, stages.filter((stage) => stage !== "storage-handoff").join(" ")]
      })
    },
  },
  {
    name: "a second page is refused the volume of the first one, ends, and has it after that one",
    right: ["WORKSPACE_BUSY", "ended", "from the first\n", {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const other = await openBeside()
      const left = await leftBy(async () => {
        const first = createRuntime(inVolume("life-two"))
        await sh(first, "echo from the first >/work/file")
        const second = other.life.createRuntime(inVolume("life-two"))
        said.push(await codeOf(second.filesystem.ready()))
        await second.dispose()
        said.push("ended")
        await first.dispose()
        const third = other.life.createRuntime(inVolume("life-two"))
        said.push(await sh(third, "cat /work/file"))
        await third.dispose()
      })
      other.close()
      return said.concat(left)
    },
  },
  {
    name: "a page that is left saves what its programs have just written, and gives its volume away",
    right: ["last words\n", {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const other = await openBeside()
      const left = await leftBy(async () => {
        const theirs = other.life.createRuntime(inVolume("life-left"))
        await sh(theirs, "echo last words >/work/file")
        other.close()
        const options = { workspaceOwnership: { onBusy: "wait" } } as const
        await withRuntime(inVolume("life-left", options), async (next) => {
          said.push(await sh(next, "cat /work/file"))
        })
      })
      return said.concat(left)
    },
  },
  {
    name: "a page that starts everything at once is refused a volume that somebody has, new or not",
    right: ["WORKSPACE_BUSY", "WORKSPACE_BUSY", "WORKSPACE_BUSY", "WORKSPACE_BUSY", {}],
    async got(place) {
      await place.runtime.dispose()
      const volume = "life-quick"
      const giveBack = await ownVolume(volume)
      const said: unknown[] = []
      const left = await leftBy(async () => {
        // The second one knows that somebody has used this volume.
        for (let i = 0; i < 2; i++) {
          const quick = new QuickStart({ ...QUICK, volume })
          said.push(await codeOf(quick.saves.promise), await codeOf(quick.sh(["-c", "true"])))
          await quick.stop()
        }
        giveBack()
      })
      return said.concat(left)
    },
  },
  {
    name: "a runtime that ends while it waits for a volume leaves nothing, and lets nobody wait",
    right: ["Runtime is disposed", {}],
    async got(place) {
      await place.runtime.dispose()
      const giveBack = await ownVolume("life-waits")
      let reason: unknown
      const left = await leftBy(async () => {
        const stages: string[] = []
        const runtime = createRuntime(
          inVolume("life-waits", {
            workspaceOwnership: { onBusy: "wait" },
            onStartupStage: (stage) => void stages.push(stage),
          }),
        )
        const waiting = codeOf(runtime.filesystem.ready())
        await until(() => stages.includes("lock-waiting"))
        await runtime.dispose()
        reason = await waiting
        giveBack()
      })
      return [reason, left]
    },
  },
  {
    name: "programs find the machine's name and the page's time zone",
    right: [`${MACHINE_ID}\n`, "/usr/share/zoneinfo/Asia/Tokyo\n", "TZif", "TZif", "none\n"],
    async got(place) {
      await place.runtime.dispose()
      const options = { timezone: "Asia/Tokyo", filesystem: { machineId: MACHINE_ID } }
      return withRuntime(options, async (runtime) => [
        await sh(runtime, "cat /etc/machine-id"),
        (await sh(runtime, "ls -l /etc/localtime")).split(" -> ")[1],
        await sh(runtime, "head -c 4 /etc/localtime"),
        await sh(runtime, "head -c 4 /usr/share/zoneinfo/America/New_York"),
        await sh(runtime, "test -e /usr/share/zoneinfo/Asia/Nowhere || echo none"),
      ])
    },
  },
  {
    name: "a disk that hangs is given up, its runtime says so, and the next one has all that was saved",
    right: ["OWNER_LOST", "saved\n", {}],
    async got(place) {
      await place.runtime.dispose()
      let said = ""
      let failure: unknown
      const left = await leftBy(async () => {
        const stuck = createRuntime(
          inVolume("life-stuck", {
            filesystem: { shutdownTimeoutMs: 300 },
            workers: { disk: hangingDisk },
          }),
        )
        await sh(stuck, "echo saved >/work/first; sync")
        await stuck.filesystem.writeFile("/work/second", encoder.encode(HANG))
        failure = await codeOf(stuck.dispose())
        // The browser needs a moment to end the Worker that hangs, and nobody can have the volume before.
        const patient = { workspaceOwnership: { onBusy: "wait" } } as const
        await withRuntime(inVolume("life-stuck", patient), async (next) => {
          said = await sh(next, "cat /work/first")
        })
      })
      return [failure, said, left]
    },
  },
  {
    name: "a runtime that ends while programs wait for a Worker ends all of them, and starts no other",
    right: [true, {}],
    async got(place) {
      await place.runtime.dispose()
      let ended = 0
      const wanted = 3 * navigator.hardwareConcurrency
      const left = await leftBy(async () => {
        const runtime = createRuntime()
        await sh(runtime, "true")
        const commands = Array.from({ length: wanted }, () =>
          runtime.run(DASH, ["-c", "while :; do :; done"], { env: ENV }).then(
            () => ended++,
            () => ended++,
          ),
        )
        await sleep(200)
        await runtime.dispose()
        await Promise.all(commands)
      })
      return [ended === wanted, left]
    },
  },
  {
    name: "programs that a command has left behind are over when the page's hooks run",
    right: [true, true, {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(async () => {
        const runtime = createRuntime()
        const written = async (): Promise<number> =>
          (await runtime.filesystem.readText(TICKS))?.length ?? 0
        await sh(runtime, `(while echo >>${TICKS}; do sleep 0.02; done) >/dev/null 2>&1 &`)
        said.push(await until(async () => (await written()) > 0))
        runtime.onDispose(async () => {
          // One that was in the middle of a call may still finish it.
          await sleep(100)
          const before = await written()
          await sleep(300)
          said.push((await written()) === before)
        })
        await runtime.dispose()
      })
      return said.concat(left)
    },
  },
  {
    name: "a program that waits for a Worker can be killed, and then waits no longer",
    right: ["kill", "kill", "still here\n", {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(() =>
        withRuntime({}, async (runtime) => {
          await sh(runtime, "true")
          const busy = Array.from({ length: FULL_HOUSE }, () =>
            runtime.spawn(DASH, LOOP, { env: ENV }),
          )
          await sleep(500)
          const late = runtime.spawn(DASH, LOOP, { env: ENV })
          await sleep(STARTED_MS)
          const second = await late.kill()
          for (const command of busy) void command.kill()
          const first = await busy[0]!.result
          said.push(first.stopRequested, second.stopRequested, await sh(runtime, "echo still here"))
        }),
      )
      return said.concat(left)
    },
  },
  {
    name: "without memory for another Worker, programs share the one that there is",
    right: ["0 1 2 3", "RangeError", {}],
    async got(place) {
      await place.runtime.dispose()
      const failures = new Set<string>()
      const said: string[] = []
      let made = 0
      const program = (): Worker => {
        if (made++ > 0) throw new RangeError("Array buffer allocation failed")
        return programWorker()
      }
      const options: RuntimeOptions = {
        workers: { program },
        onError: (error) => void failures.add(nameOf(error)),
      }
      const left = await leftBy(() =>
        withRuntime(options, async (runtime) => {
          const count = "i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; echo $0"
          const all = Array.from({ length: 4 }, (_, at) =>
            runtime.run(DASH, ["-c", count, String(at)], { env: ENV }),
          )
          for (const { stdout } of await Promise.all(all)) said.push(textOf(stdout.bytes).trim())
        }),
      )
      return [said.join(" "), Array.from(failures).join(" "), left]
    },
  },
  {
    name: "a page names its own Workers, and is told when one of them isn't there",
    right: [["disk", "program"], "hi\n", true],
    async got(place) {
      await place.runtime.dispose()
      const made = new Set<string>()
      const from = (kind: string, path: string) => (): Worker => {
        made.add(kind)
        return new Worker(path, { type: "module" })
      }
      const workers = {
        disk: from("disk", "/disk-worker.js"),
        program: from("program", "/worker.js"),
      }
      const said = await withRuntime(inVolume("life-sources", { workers }), (runtime) =>
        sh(runtime, "echo hi"),
      )
      const missing = new URL("/nowhere.js", location.href)
      const why = await withRuntime({ workers: { program: missing } }, ({ filesystem }) =>
        codeOf(filesystem.ready()),
      )
      return [Array.from(made).toSorted(), said, String(why).includes(missing.href)]
    },
  },
  {
    name: "a Worker that doesn't stop holds up no end, and its memory counts until it is gone",
    right: ["free", true, {}],
    async got(place) {
      await place.runtime.dispose()
      const stubborn: { readonly worker: Worker; readonly stop: () => void }[] = []
      const program = (): Worker => {
        const worker = programWorker()
        stubborn.push({ worker, stop: worker.terminate.bind(worker) })
        worker.terminate = () => {}
        return worker
      }
      const said: unknown[] = []
      const left = await leftBy(async () => {
        const runtime = createRuntime({ workers: { program } })
        await sh(runtime, "true")
        void runtime.run(DASH, LOOP, { env: ENV }).catch(() => {})
        await sleep(100)
        await runtime.dispose()
        said.push(runtimeAvailability().state)
        await sleep(100)
        said.push(reserved() > 0)
        for (const { stop } of stubborn) stop()
      })
      return said.concat(left)
    },
  },
  {
    name: "a made-up pagehide changes nothing: waits still end, and the volume stays",
    right: [true, "changed", "still here\n"],
    async got(place) {
      await place.runtime.dispose()
      return withRuntime(inVolume("life-made-up"), async (runtime) => {
        await sh(runtime, "echo before >/work/file; sync")
        dispatchEvent(new PageTransitionEvent("pagehide"))
        await sleep(100)
        const hasVolume = (await heldLocks()).includes(volumeLock("life-made-up"))
        const word = new Int32Array(new SharedArrayBuffer(4))
        const waiting = Promise.resolve(waitOnPage(word, 0, 0).value).then(() => "changed")
        Atomics.notify(word, 0)
        const ended = await Promise.race([waiting, sleep(SETTLE_MS).then(() => "nothing")])
        return [hasVolume, ended, await sh(runtime, "echo still here")]
      })
    },
  },
  {
    name: "a hidden page gives its volume to others and takes it back",
    right: [true, "before\nafter\n"],
    async got(place) {
      await place.runtime.dispose()
      const eyes = new Eyes()
      const isFree = async (): Promise<boolean> =>
        !(await heldLocks()).includes(volumeLock("life-parked"))
      const work = async (runtime: Runtime): Promise<unknown> => {
        await sh(runtime, "echo before >/work/file")
        eyes.see(Sight.Hidden)
        const wasFree = await until(isFree)
        eyes.see(Sight.Visible)
        return [wasFree, await sh(runtime, "echo after >>/work/file; sync; cat /work/file")]
      }
      return withRuntime(inVolume("life-parked"), work, undefined, eyes)
    },
  },
  {
    name: "a volume that somebody has taken from a hidden page is lost for it",
    right: ["superseded", true, {}],
    async got(place) {
      await place.runtime.dispose()
      const eyes = new Eyes()
      const losses: string[] = []
      let isLost = false
      const left = await leftBy(() =>
        withRuntime(
          inVolume("life-lost"),
          async (runtime) => {
            const { filesystem } = runtime
            filesystem.onOwnershipLost = ({ reason }) => void losses.push(reason)
            await sh(runtime, "echo mine >/work/file")
            eyes.see(Sight.Hidden)
            const giveBack = await ownVolume("life-lost")
            eyes.see(Sight.Visible)
            await until(() => losses.length > 0)
            isLost = filesystem.ownershipLost
            giveBack()
          },
          undefined,
          eyes,
        ),
      )
      return [losses.join(" "), isLost, left]
    },
  },
]
