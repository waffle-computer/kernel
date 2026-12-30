/** How a runtime starts and ends in a real browser, and what is left of it. Each case has runtimes of its own, one after the other. */
import { waitOnPage } from "../../../../../kernel/events/page-waits.ts"
import { Sight } from "../../../../../kernel/page/api/life/parking.ts"
import { createRuntime, runtimeAvailability } from "../../../../../kernel/page/api/start.ts"
import type { Runtime, RuntimeOptions } from "../../../../../runtime.ts"
import { DASH, ENV, type PageCase, sleep, textOf } from "../case.ts"
import { codeOf, openBeside, ownVolume, sh, STARTED_MS } from "./in-page.ts"
import {
  encoder,
  Eyes,
  hangingDisk,
  hangingFlush,
  whenDiskHangs,
  inVolume,
  isVolumeFree,
  leftBy,
  MARK,
  reserved,
  SETTLE_MS,
  TICKS,
  until,
  withRuntime,
} from "./tools.ts"

const MACHINE_ID = "0123456789abcdef0123456789abcdef"
const nameOf = (error: unknown): string => (error instanceof Error ? error.name : String(error))
/** The kernel's own Worker for programs. */
const programWorker = (): Worker => new Worker("/worker.js", { type: "module" })
const LOOP = ["-c", "while :; do :; done"]
/** As many programs as can run at a time. None of them ever ends or rests. */
const FULL_HOUSE = 8
/** Programs that wait for this file end once it is there. */
const GO = "/tmp/go"
/** Longer than any disk needs for a few pages. A page that waits so long was never told that they are saved. */
const SAVED_MS = 20_000
const WAITS = { workspaceOwnership: { onBusy: "wait" } } as const
/** A disk Worker that nobody asks for anything has long begun with what it does between commits. */
const IDLE_MS = 1000
/** Shorter than a program waits for a Worker of its own. */
const MORE_MS = 50

export const lifeCases: readonly PageCase[] = [
  {
    name: "a refused launcher starts no Workers and leaves the workspace free",
    right: ["option launcher is not built yet", 0, "free", true, "again\n", {}],
    async got(place) {
      await place.runtime.dispose()
      const name = "life-refused"
      let starts = 0
      const make = (path: string) => (): Worker => {
        starts++
        return new Worker(path, { type: "module" })
      }
      const launcher = (): never => {
        throw new Error("unused")
      }
      const workers = { program: make("/worker.js"), disk: make("/disk-worker.js") }
      const options = inVolume(name, { programs: { launcher }, workers })
      const reason = await codeOf(withRuntime(options, async () => {}))
      const state = runtimeAvailability().state
      const free = await isVolumeFree(name)
      let said = ""
      const left = await leftBy(() =>
        withRuntime(inVolume(name), async (runtime) => {
          said = await sh(runtime, "echo again")
        }),
      )
      return [reason, starts, state, free, said, left]
    },
  },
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
    right: ["saved", "last words\n", {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const other = await openBeside()
      const left = await leftBy(async () => {
        const theirs = other.life.createPatientRuntime(inVolume("life-left"), SAVED_MS)
        await sh(theirs, "echo last words >/work/file")
        const start = performance.now()
        other.close()
        said.push(performance.now() - start < SAVED_MS ? "saved" : "nobody let go of the file")
        await withRuntime(inVolume("life-left", WAITS), async (next) => {
          said.push(await sh(next, "cat /work/file"))
        })
      })
      return said.concat(left)
    },
  },
  {
    // A page that waited for its disk would never let this one go on.
    name: "a page that is left while its disk hangs goes away, and the next one has all that was saved before",
    right: ["saved\nnothing else\n", {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const other = await openBeside()
      const left = await leftBy(async () => {
        const workers = { disk: () => hangingDisk(other.Worker) }
        const theirs = other.life.createRuntime(inVolume("life-cut", { workers }))
        await sh(theirs, "echo saved >/work/first; sync")
        await sh(theirs, `echo ${MARK} >/work/second`)
        other.close()
        await withRuntime(inVolume("life-cut", WAITS), async (next) => {
          said.push(await sh(next, "cat /work/first; test -e /work/second || echo nothing else"))
        })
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
    right: [["OWNER_LOST", true, "saved"], ["OWNER_LOST", true, "saved"], {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(async () => {
        said.push(await stalledSave("life-stuck", hangingDisk, "writing the volume"))
        said.push(await stalledSave("life-flush", hangingFlush, "waiting for a disk flush"))
      })
      return said.concat(left)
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
    name: "what a command has left in the background is over when the page's hooks run",
    right: [true, true, {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(async () => {
        const runtime = createRuntime()
        const written = async (): Promise<number> =>
          (await runtime.filesystem.readText(TICKS))?.length ?? 0
        // That command isn't over as long as somebody of its tree runs.
        sh(runtime, `(while echo >>${TICKS}; do sleep 0.02; done) >/dev/null 2>&1 &`).catch(
          () => {},
        )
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
    right: ["RangeError", "all at once", "all ended", {}],
    async got(place) {
      await place.runtime.dispose()
      const failures = new Set<string>()
      const said: unknown[] = []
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
          const script = `echo >>${TICKS}; until test -e ${GO}; do :; done; echo $0`
          const all: ReturnType<Runtime["run"]>[] = []
          // The page asks for a Worker when it finds somebody in the queue. One that looks late needs some more programs.
          const oneMore = async (): Promise<boolean> => {
            all.push(runtime.run(DASH, ["-c", script, String(all.length)], { env: ENV }))
            await sleep(MORE_MS)
            return failures.size > 0
          }
          await runtime.filesystem.ready()
          await until(oneMore)
          said.push(Array.from(failures).join(" "))
          const areRunning = async (): Promise<boolean> =>
            (await runtime.filesystem.readText(TICKS))?.length === all.length
          said.push((await until(areRunning)) ? "all at once" : "not all at once")
          await runtime.filesystem.writeFile(GO, encoder.encode(""))
          const texts = (await Promise.all(all)).map(({ stdout }) => textOf(stdout.bytes).trim())
          said.push(texts.every((text, at) => text === String(at)) ? "all ended" : texts.join(" "))
        }),
      )
      return said.concat(left)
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
        const hasVolume = !(await isVolumeFree("life-made-up"))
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
      const work = async (runtime: Runtime): Promise<unknown> => {
        await sh(runtime, "echo before >/work/file")
        eyes.see(Sight.Hidden)
        const wasFree = await until(() => isVolumeFree("life-parked"))
        eyes.see(Sight.Visible)
        return [wasFree, await sh(runtime, "echo after >>/work/file; sync; cat /work/file")]
      }
      return withRuntime(inVolume("life-parked"), work, undefined, eyes)
    },
  },
  {
    name: "a volume that somebody has taken from a hidden page is lost for it, and its files say so",
    right: ["superseded", true, "failed", ["OWNER_LOST", "OWNER_LOST", "OWNER_LOST"], {}],
    async got(place) {
      await place.runtime.dispose()
      const eyes = new Eyes()
      const losses: string[] = []
      let said: readonly unknown[] = []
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
            const calls = [
              filesystem.readFile("/work/file"),
              filesystem.writeFile("/work/file", "more"),
              filesystem.sync(),
            ]
            const codes = await Promise.all(calls.map(codeOf))
            said = [filesystem.ownershipLost, filesystem.state.status, codes]
            giveBack()
          },
          undefined,
          eyes,
        ),
      )
      return [losses.join(" "), ...said, left]
    },
  },
  ...[true, false].map((hasFile): PageCase => ({
    name: `a parked page goes on after another tab only opened its volume, with a file in /tmp: ${hasFile}`,
    right: [true, [], false, hasFile ? "mine\nfile\n" : "mine\n"],
    async got(place) {
      await place.runtime.dispose()
      const eyes = new Eyes()
      const volume = `life-looked-${hasFile}`
      const work = async (runtime: Runtime): Promise<unknown> => {
        const { filesystem } = runtime
        const losses: string[] = []
        filesystem.onOwnershipLost = ({ reason }) => void losses.push(reason)
        const make = hasFile ? "echo mine >/tmp/file" : ":"
        await sh(runtime, `echo mine >/work/file; ${make}; sync`)
        eyes.see(Sight.Hidden)
        const wasFree = await until(() => isVolumeFree(volume))
        const other = await openBeside()
        const theirs = other.life.createRuntime(inVolume(volume))
        await theirs.filesystem.ready()
        await sleep(IDLE_MS)
        await theirs.dispose()
        other.close()
        eyes.see(Sight.Visible)
        // A page that has lost its volume answers nothing.
        const said = await Promise.race([
          sh(runtime, "cat /work/file; ls /tmp").catch(String),
          sleep(SETTLE_MS).then(() => "nothing"),
        ])
        return [wasFree, losses, filesystem.ownershipLost, said]
      }
      return withRuntime(inVolume(volume), work, undefined, eyes)
    },
  })),
]

/** Keep the same call pending through a hide, a return and shutdown. Only the first file has a durability promise. */
async function stalledSave(volume: string, disk: () => Worker, step: string): Promise<unknown[]> {
  const eyes = new Eyes()
  const options = inVolume(volume, { filesystem: { shutdownTimeoutMs: 300 }, workers: { disk } })
  const stuck = createRuntime(options, undefined, eyes)
  await stuck.filesystem.writeFileDurable("/work/first", "saved")
  const hangs = whenDiskHangs()
  await stuck.filesystem.writeFile("/work/second", encoder.encode(MARK))
  await hangs
  eyes.see(Sight.Hidden)
  eyes.see(Sight.Visible)
  const ending = stuck.dispose()
  const code = await codeOf(ending)
  const reason = await ending.catch(String)
  // Chromium may take two seconds to end the Worker. The next start has to wait for its file.
  const saved = await withRuntime(inVolume(volume), (next) =>
    next.filesystem.readText("/work/first"),
  )
  return [code, reason?.includes(step) ? true : reason, saved]
}
