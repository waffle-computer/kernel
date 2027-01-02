/** The end of a runtime in a real browser when something is in its way: a hidden page, a disk in trouble, a start that isn't over. */
import { Sight } from "../../../../../kernel/page/api/life/parking.ts"
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { VfsErrorCode } from "../../../../../vfs/shared/error-code.ts"
import { DASH, ENV, type PageCase, sleep } from "../case.ts"
import { failedStartLimitMs, failStarts, reasons } from "./failing-starts.ts"
import { codeOf, sh } from "./in-page.ts"
import {
  encoder,
  Eyes,
  fullDisk,
  hangingDisk,
  inStep,
  inVolume,
  isVolumeFree,
  leftBy,
  MARK,
  printed,
  SETTLE_MS,
  STEP_MS,
  TICKS,
  until,
  whenDiskHangs,
  withRuntime,
} from "./tools.ts"

const OLD = "/work/old"
const IMPATIENT_MS = 300
/** As long as a disk has by itself. On a busy computer Firefox took almost nine seconds only to close the file. */
const DISK_MS = 10_000
const withOldFile = (name: string): Promise<unknown> =>
  withRuntime(inVolume(name), (runtime) => sh(runtime, `echo old >${OLD}`))
/** Its page is hidden, and has given its volume away before anybody has read a file. */
async function parked(name: string): Promise<Runtime> {
  const eyes = new Eyes()
  const runtime = createRuntime(inVolume(name), undefined, eyes)
  await runtime.filesystem.ready()
  eyes.see(Sight.Hidden)
  if (!(await until(() => isVolumeFree(name)))) throw new Error("the page has kept its volume")
  return runtime
}
const UNREAD = "/work/a/b"
/** Such a page that has begun to watch a folder. It can't: nobody has read the folder, and the disk is away. */
async function parkedWatcher(name: string): Promise<Runtime> {
  await printed(name, `mkdir -p ${UNREAD}; echo old >${UNREAD}/c`)
  const runtime = await parked(name)
  runtime.filesystem.watch(UNREAD, {})
  await sleep(100)
  return runtime
}
const HOOKS: readonly ((runtime: Runtime) => Promise<unknown>)[] = [
  ({ filesystem }) => filesystem.writeFile("/work/new", encoder.encode("from a hook")),
  ({ filesystem }) => filesystem.readText(OLD),
  ({ filesystem }) => filesystem.remove(OLD),
]
/** Whatever a page may have been through when its runtime ends. */
const WAYS: Readonly<Record<string, readonly Sight[]>> = {
  "is seen all the time": [],
  "is hidden": [Sight.Hidden],
  "is hidden and seen again": [Sight.Hidden, Sight.Visible],
  "is left": [Sight.Left],
  "is left and restored": [Sight.Left, Sight.Restored],
  "is left, restored and hidden": [Sight.Left, Sight.Restored, Sight.Hidden],
}
interface Moment {
  /** After each of these ways. */
  readonly pauseMs: number
  /** The page is left as soon as the end has begun. */
  readonly isLeft: boolean
}
const momentsOf = (sights: readonly Sight[]): readonly Moment[] =>
  (sights.length > 0 ? [0, 20] : [0]).flatMap((pauseMs) =>
    [false, true].map((isLeft) => ({ pauseMs, isLeft })),
  )
const savedWhenIt = (what: string, sights: readonly Sight[]): PageCase => {
  const moments = momentsOf(sights)
  const volume = `end-${what.replaceAll(/\W+/g, "-")}`
  return {
    name: `what a page wrote is saved when it ${what} before its end`,
    right: [[], moments.map((_, at) => at).join(" ")],
    // A start and an end for each moment, and the page that reads.
    limitMs: (2 * moments.length + 1) * STEP_MS,
    async got(place) {
      await place.runtime.dispose()
      const failures: unknown[] = []
      for (const [at, { pauseMs, isLeft }] of moments.entries()) {
        const eyes = new Eyes()
        const runtime = createRuntime(inVolume(volume), undefined, eyes)
        const writing = sh(runtime, `echo ${at} >>/work/log || echo failed`)
        const output = await inStep(`start ${at}`, writing)
        if (output) failures.push(`${at}: ${output}`)
        for (const sight of sights) {
          eyes.see(sight)
          await sleep(pauseMs)
        }
        const ending = runtime.dispose().catch(String)
        if (isLeft) eyes.see(Sight.Left)
        const failure = await inStep(`end ${at}`, ending)
        if (failure !== undefined) failures.push(`${at}: ${failure}`)
      }
      const log = await inStep("the page that reads", printed(volume, "echo $(cat /work/log)"))
      return [failures, log.trim()]
    },
  }
}

export const endCases: readonly PageCase[] = [
  {
    name: "a hook that needs a file of a volume that the page has given away is told so, and the runtime ends",
    right: ["ECANCELED", "ECANCELED", "ECANCELED", {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      await withOldFile("end-hooks")
      const left = await leftBy(async () => {
        for (const hook of HOOKS) {
          const runtime = await parked("end-hooks")
          runtime.onDispose(async () => void (await hook(runtime)))
          said.push(await codeOf(runtime.dispose()))
        }
      })
      return said.concat(left)
    },
  },
  {
    name: "a start that fails once it has the volume gives it back, so the next one on this page has it at once",
    right: [reasons, reasons.map(() => "old\n"), {}],
    limitMs: failedStartLimitMs,
    async got(place) {
      await place.runtime.dispose()
      const volume = "end-failed-start"
      await inStep("preparing the volume", withOldFile(volume))
      const options = inVolume(volume, {
        workspaceOwnership: { onBusy: "error", reloadGraceMs: 0 },
      })
      const read: string[] = []
      const readNext = (): Promise<void> =>
        withRuntime(options, async (runtime) => void read.push(await sh(runtime, `cat ${OLD}`)))
      let said: unknown[] = []
      const left = await leftBy(async () => void (said = await failStarts(volume, readNext)))
      return [said, read, left]
    },
  },
  {
    name: "a call that waits for such a volume is answered when the runtime ends",
    right: ["ECANCELED", {}],
    async got(place) {
      await place.runtime.dispose()
      await withOldFile("end-open-call")
      let reading: Promise<unknown> = Promise.resolve()
      const left = await leftBy(async () => {
        const runtime = await parked("end-open-call")
        reading = codeOf(runtime.filesystem.readText(OLD))
        await sleep(100)
        await runtime.dispose()
      })
      return [await Promise.race([reading, sleep(SETTLE_MS).then(() => "nothing")]), left]
    },
  },
  {
    name: "nor does a watch that waits for such a volume hold up a hook or a call behind it",
    right: ["ECANCELED", "ECANCELED", {}],
    async got(place) {
      await place.runtime.dispose()
      let reading: Promise<unknown> = Promise.resolve()
      let ofHook: unknown
      const left = await leftBy(async () => {
        const behind = await parkedWatcher("end-watch-call")
        reading = codeOf(behind.filesystem.readText(`${UNREAD}/c`))
        await behind.dispose()
        const hooked = await parkedWatcher("end-watch-hook")
        hooked.onDispose(async () => void (await hooked.filesystem.readText(`${UNREAD}/c`)))
        ofHook = await codeOf(hooked.dispose())
      })
      return [await Promise.race([reading, sleep(SETTLE_MS).then(() => "nothing")]), ofHook, left]
    },
  },
  {
    name: "a disk that hangs keeps no hook that needs it from its end",
    right: [["ECANCELED", "OWNER_LOST"], {}],
    async got(place) {
      await place.runtime.dispose()
      await withOldFile("end-stuck")
      let codes: unknown
      const left = await leftBy(async () => {
        const hangs = whenDiskHangs()
        const options = {
          filesystem: { shutdownTimeoutMs: IMPATIENT_MS },
          workers: { disk: hangingDisk },
        }
        const runtime = createRuntime(inVolume("end-stuck", options))
        await runtime.filesystem.writeFile("/work/new", encoder.encode(MARK))
        sh(runtime, "sync").catch(() => {})
        await hangs
        runtime.onDispose(async () => void (await runtime.filesystem.readText(OLD)))
        codes = await runtime
          .dispose()
          .catch(({ errors }: AggregateError) =>
            Promise.all(errors.map((error) => codeOf(Promise.reject(error)))),
          )
      })
      return [codes, left]
    },
  },
  {
    name: "what a full disk has refused is told at the end, also when the page was hidden by then",
    right: ["OWNER_LOST", "saved\ngone\n", "OWNER_LOST", "saved\ngone\n"],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      for (const isHidden of [false, true]) {
        const name = `end-full-${isHidden}`
        const eyes = new Eyes()
        const runtime = createRuntime(
          inVolume(name, {
            workers: { disk: fullDisk },
            filesystem: { shutdownTimeoutMs: IMPATIENT_MS },
          }),
          undefined,
          eyes,
        )
        await sh(runtime, "echo saved >/work/first; sync")
        await runtime.filesystem.writeFile("/work/new", encoder.encode(MARK))
        if (isHidden) eyes.see(Sight.Hidden)
        if (isHidden) await until(() => isVolumeFree(name))
        said.push(await codeOf(runtime.dispose()))
        said.push(await printed(name, "cat /work/first; test -e /work/new || echo gone"))
      }
      return said
    },
  },
  {
    name: "a start that ends at any moment leaves nothing, and the next one can have its volume",
    right: [[], {}],
    async got(place) {
      await place.runtime.dispose()
      const failures: unknown[] = []
      const left = await leftBy(async () => {
        for (let ms = 0; ms < 60; ms += 3) {
          const runtime = createRuntime(ms % 2 === 0 ? {} : inVolume("end-early"))
          const starting = codeOf(runtime.filesystem.ready())
          await sleep(ms)
          const failure = await codeOf(runtime.dispose())
          if (failure !== undefined) failures.push(`${ms} ms: ${failure}`)
          // The runtime before this one has ended, whatever it was doing.
          if ((await starting) === VfsErrorCode.WorkspaceBusy) failures.push(`${ms} ms: busy`)
        }
      })
      return [failures, left]
    },
  },
  {
    name: "a program that was asked for just before the end does not run beside the hooks",
    right: [0, 0, 0],
    async got(place) {
      await place.runtime.dispose()
      const more: number[] = []
      const script = `while echo >>${TICKS}; do sleep 0.01; done`
      const start = async (pause: () => Promise<unknown>): Promise<void> => {
        const runtime = createRuntime()
        const written = async (): Promise<number> =>
          (await runtime.filesystem.readText(TICKS))?.length ?? 0
        await sh(runtime, "true")
        runtime.run(DASH, ["-c", script], { env: ENV }).catch(() => {})
        await pause()
        runtime.onDispose(async () => {
          await sleep(100)
          const before = await written()
          await sleep(200)
          more.push((await written()) - before)
        })
        await runtime.dispose()
      }
      await start(() => Promise.resolve())
      await start(() => sleep(0))
      await start(() => sleep(2))
      return more
    },
  },
  {
    name: "what a page writes as soon as somebody looks at it again is saved, also when it ends at once",
    right: "1 2 3 4\n",
    async got(place) {
      await place.runtime.dispose()
      for (let round = 1; round <= 4; round++) {
        const eyes = new Eyes()
        const runtime = createRuntime(inVolume("end-back"), undefined, eyes)
        await sh(runtime, "cat /work/* >/dev/null 2>&1")
        eyes.see(Sight.Hidden)
        await until(() => isVolumeFree("end-back"))
        eyes.see(Sight.Visible)
        await runtime.filesystem.writeFile(`/work/${round}`, encoder.encode("new"))
        await runtime.dispose()
      }
      return printed("end-back", "cd /work; echo *")
    },
  },
  {
    name: "a hook that takes longer than the disk may takes no time from it",
    right: [undefined, "saved\n"],
    async got(place) {
      await place.runtime.dispose()
      const options = { filesystem: { shutdownTimeoutMs: DISK_MS } }
      const runtime = createRuntime(inVolume("end-slow-hook", options))
      await sh(runtime, "echo saved >/work/file; sync")
      runtime.onDispose(() => sleep(DISK_MS + IMPATIENT_MS))
      const said = await codeOf(runtime.dispose())
      return [said, await printed("end-slow-hook", "cat /work/file")]
    },
  },
  ...Object.entries(WAYS).map(([what, sights]) => savedWhenIt(what, sights)),
]
