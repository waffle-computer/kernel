/** What a runtime saves at its end when the disk is slow or fails for a moment. Expected is what `docs/storage.md` says of `dispose()`. */
import { installPrograms } from "../../../kernel/page/api/catalog.ts"
import { createRuntime, runtimeAvailability } from "../../../kernel/page/api/start.ts"
import { Doing, G } from "../../../kernel/tables/layout.ts"
import type { RuntimeOptions } from "../../../runtime.ts"
import { type PageCase, Place, sleep, textOf } from "../../kernel/page/api/case.ts"
import { prepared } from "../../kernel/page/api/catalog/cases.ts"
import { codeOf, ownVolume, sh } from "../../kernel/page/api/life/in-page.ts"
import {
  encoder,
  fullDisk,
  inVolume,
  leftBy,
  MARK,
  until,
  withRuntime,
} from "../../kernel/page/api/life/tools.ts"
import { fullForNow, isListening, noRoom, Room, slowDisk } from "./disks.ts"

const NEW = "/work/new"
const FILES = 6
/** Each call of the slow disk takes this long. A save needs more than two, so all of them take longer than the limit, and none does alone. */
const SLOW_MS = 700
const LIMIT_MS = 1_400
/** After a refusal the kernel waits a second before it asks the disk again. An end that only waited for that would find nothing saved. */
const SHORT_MS = 500
/** Such an end tries again until its limit is over, so that one is short. */
const NEVER_SAVED: RuntimeOptions = {
  workers: { disk: fullDisk },
  filesystem: { shutdownTimeoutMs: SHORT_MS },
}
/** Time for something that should not happen. */
const SETTLE_MS = 100
const saved = (name: string, script: string): Promise<string> =>
  withRuntime(inVolume(name), (runtime) => sh(runtime, script))

/** The page looks at its disk Worker at least this often. */
const LOOK_MS = 50
const CALLS: readonly Doing[] = [Doing.Load, Doing.Write, Doing.Flush]
/** The disk Worker waits for something, and not for the browser's storage. */
function isResting(words: Int32Array, room: Int32Array): boolean {
  const doing = Atomics.load(words, G.DiskDoing) as Doing
  return doing === Doing.Sleep || (isListening(room) && !CALLS.includes(doing))
}
type Play = <T>(place: Place, room: Int32Array, work: () => Promise<T>) => Promise<T>
/**
 * For the page, time passes during `work` only while the disk Worker rests. One call of a real disk can take longer than a short limit,
 * and then the page gives up rightly, whatever the kernel did. An end that leaves the disk at rest still uses up its limit.
 */
const whileDiskRests: Play = async ({ files }, room, work) => {
  const words = new Int32Array(files.memory)
  const { now } = performance
  const started = performance.now()
  let last = started
  let rested = 0
  performance.now = () => {
    const at = now.call(performance)
    if (isResting(words, room)) rested += Math.min(at - last, LOOK_MS)
    last = at
    return started + rested
  }
  try {
    return await work()
  } finally {
    performance.now = now
  }
}
/** Nothing is played. */
const inRealTime: Play = (_place, _room, work) => work()

/** Each case has a volume of its own, or it could find the file of another one. */
const savedAfterRefusal = (
  name: string,
  volume: string,
  filesystem: RuntimeOptions["filesystem"] = {},
  played = inRealTime,
): PageCase => ({
  name,
  right: ["ENOSPC", undefined, `${MARK}\n`, {}],
  async got(place) {
    await place.runtime.dispose()
    const said: unknown[] = []
    const room = noRoom()
    const left = await leftBy(async () => {
      const options = { workers: { disk: () => fullForNow(room) }, filesystem }
      const own = new Place(inVolume(volume, options))
      const { runtime } = own
      await sh(runtime, "sync")
      await runtime.filesystem.writeFile(NEW, encoder.encode(`${MARK}\n`))
      said.push(await codeOf(runtime.filesystem.sync()))
      Atomics.store(room, 0, Room.FREE)
      said.push(await played(own, room, () => codeOf(runtime.dispose())))
      said.push(await saved(volume, `cat ${NEW}`))
    })
    return said.concat(left)
  },
})

export const endCases: readonly PageCase[] = [
  savedAfterRefusal(
    "what a full disk has refused is saved at the end when there is room again",
    "save-later",
  ),
  savedAfterRefusal(
    "also with a limit that is over before the disk would be asked again",
    "save-short",
    { shutdownTimeoutMs: SHORT_MS },
    whileDiskRests,
  ),
  {
    name: "a try that is under way when the end begins, and is refused, is not the last one",
    right: ["ENOSPC", true, undefined, `${MARK}\n`, {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const room = noRoom()
      const left = await leftBy(async () => {
        const options = { workers: { disk: () => fullForNow(room) } }
        const runtime = createRuntime(inVolume("save-trying", options))
        await sh(runtime, "sync")
        await runtime.filesystem.writeFile(NEW, encoder.encode(`${MARK}\n`))
        said.push(await codeOf(runtime.filesystem.sync()))
        Atomics.store(room, 0, Room.HOLDS_THE_NEXT)
        // The kernel tries again by itself after a second.
        said.push(await until(() => Atomics.load(room, 0) === Room.HOLDS))
        const ending = codeOf(runtime.dispose())
        await sleep(SETTLE_MS)
        Atomics.store(room, 0, Room.FREE)
        Atomics.notify(room, 0)
        said.push(await ending, await saved("save-trying", `cat ${NEW}`))
      })
      return said.concat(left)
    },
  },
  {
    name: "a save that fails once at the end is tried again",
    right: ["ENOSPC", true, undefined, `${MARK}\n`, {}],
    async got(place) {
      await place.runtime.dispose()
      const room = noRoom()
      const said: unknown[] = []
      const left = await leftBy(async () => {
        const options = { workers: { disk: () => fullForNow(room) } }
        const runtime = createRuntime(inVolume("save-again", options))
        await sh(runtime, "sync")
        await runtime.filesystem.writeFile(NEW, encoder.encode(`${MARK}\n`))
        // The next try by itself is a second away now, so the end has the one that is refused.
        said.push(await codeOf(runtime.filesystem.sync()))
        Atomics.store(room, 0, Room.AFTER_ONE_MORE)
        const ended = await codeOf(runtime.dispose())
        // Without that refusal this case would show nothing.
        said.push(Atomics.load(room, 0) === Room.FREE, ended)
        said.push(await saved("save-again", `cat ${NEW}`))
      })
      return said.concat(left)
    },
  },
  {
    name: "a disk that needs longer than the limit in all, but not for one call, saves everything",
    right: [true, undefined, `${FILES}\n`, {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      let elapsed = 0
      const step = (): void => void (elapsed += SLOW_MS)
      const options: RuntimeOptions = {
        workers: { disk: () => slowDisk(SLOW_MS, step) },
        filesystem: { shutdownTimeoutMs: LIMIT_MS },
      }
      const left = await leftBy(async () => {
        const runtime = createRuntime(inVolume("save-slow", options))
        await sh(runtime, "sync")
        for (let file = 0; file < FILES; file++)
          await runtime.filesystem.writeFile(`/work/${file}`, encoder.encode(MARK))
        // One real flush can exceed the limit by itself. Advance the page clock only for the
        // injected pauses. The Worker's actual progress messages still have to extend the wait.
        const { now } = performance
        const started = performance.now()
        elapsed = 0
        performance.now = () => started + elapsed
        try {
          const ended = await runtime.dispose().catch(String)
          said.push(elapsed > LIMIT_MS, ended)
        } finally {
          performance.now = now
        }
        said.push(await saved("save-slow", `grep -l '${MARK}' /work/* | wc -l`))
      })
      return said.concat(left)
    },
  },
  {
    name: "an end that couldn't save says only that, and says it again to whoever asks",
    right: [true, "OWNER_LOST", "free", "first\n", {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(async () => {
        const runtime = createRuntime(inVolume("save-never", NEVER_SAVED))
        await sh(runtime, "echo first >/work/first; sync")
        await runtime.filesystem.writeFile(NEW, encoder.encode(MARK))
        const ending = runtime.dispose()
        said.push(ending === runtime.dispose())
        said.push(await codeOf(ending), runtimeAvailability().state)
        said.push(await saved("save-never", "cat /work/first"))
      })
      return said.concat(left)
    },
  },
  {
    name: "an end that couldn't save names the volume",
    right: ["OWNER_LOST", true],
    async got(place) {
      await place.runtime.dispose()
      const runtime = createRuntime(inVolume("save-named", NEVER_SAVED))
      await sh(runtime, "sync")
      await runtime.filesystem.writeFile(NEW, encoder.encode(MARK))
      const failure = await runtime.dispose().then(
        () => undefined,
        (error: unknown) => error,
      )
      return [await codeOf(Promise.reject(failure)), String(failure).includes("save-named")]
    },
  },
  {
    name: "a runtime that ends while it waits for a volume has lost nothing, and its start has not failed",
    right: ["opening lock-waiting", [], {}],
    async got(place) {
      await place.runtime.dispose()
      const giveBack = await ownVolume("end-waiting")
      const stages: string[] = []
      const losses: unknown[] = []
      const left = await leftBy(async () => {
        const runtime = createRuntime(
          inVolume("end-waiting", {
            workspaceOwnership: { onBusy: "wait" },
            onStartupStage: (stage) => void stages.push(stage),
          }),
        )
        runtime.filesystem.onOwnershipLost = (loss) => void losses.push(loss)
        const waiting = codeOf(runtime.filesystem.ready())
        await until(() => stages.includes("lock-waiting"))
        await runtime.dispose()
        await waiting
        giveBack()
        // Whatever comes too late comes now.
        await sleep(SETTLE_MS)
      })
      return [stages.join(" "), losses, left]
    },
  },
  {
    name: "a first Worker that can't be made ends the start with its error, and the next runtime runs",
    right: ["no Worker for you", undefined, "hi\n", {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const program = (): Worker => {
        throw new Error("no Worker for you")
      }
      const left = await leftBy(async () => {
        const runtime = createRuntime(inVolume("no-worker", { workers: { program } }))
        said.push(await codeOf(runtime.filesystem.ready()), await codeOf(runtime.dispose()))
        said.push(await withRuntime({}, (next) => sh(next, "echo hi")))
      })
      return said.concat(left)
    },
  },
  {
    name: "a program with threads that has just ended holds up no end, and leaves nothing",
    right: ["4000\n", undefined, "free", {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(async () => {
        const runtime = createRuntime()
        await installPrograms(runtime, [await prepared("counting-threads")])
        const { stdout } = await runtime.run("/usr/bin/counting-threads")
        const ending = codeOf(runtime.dispose())
        said.push(textOf(stdout.bytes), await ending, runtimeAvailability().state)
      })
      return said.concat(left)
    },
  },
]
