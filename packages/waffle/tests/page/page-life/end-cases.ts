/** What a runtime saves at its end when the disk is slow or fails for a moment. Expected is what `docs/storage.md` says of `dispose()`. */
import { createRuntime, runtimeAvailability } from "../../../kernel/page/api/start.ts"
import type { RuntimeOptions } from "../../../runtime.ts"
import { type PageCase, sleep } from "../../kernel/page/api/case.ts"
import { codeOf, sh } from "../../kernel/page/api/life/in-page.ts"
import {
  encoder,
  fullDisk,
  inVolume,
  leftBy,
  MARK,
  ownVolume,
  until,
  withRuntime,
} from "../../kernel/page/api/life/tools.ts"
import { fullForNow, noRoom, Room, slowDisk } from "./disks.ts"

const NEW = "/work/new"
const FILES = 6
/** Each call of the slow disk takes this long. A save needs more than two, so all of them take longer than the limit, and none does alone. */
const SLOW_MS = 700
const LIMIT_MS = 1_400
/** After a refusal the kernel waits a second before it asks the disk again. An end that only waited for that would find nothing saved. */
const SHORT_MS = 500
/** Time for something that should not happen. */
const SETTLE_MS = 100
export const saved = (name: string, script: string): Promise<string> =>
  withRuntime(inVolume(name), (runtime) => sh(runtime, script))

/** Each case has a volume of its own, or it could find the file of another one. */
const savedAfterRefusal = (
  name: string,
  volume: string,
  filesystem: RuntimeOptions["filesystem"] = {},
): PageCase => ({
  name,
  right: ["ENOSPC", undefined, `${MARK}\n`, {}],
  async got(place) {
    await place.runtime.dispose()
    const said: unknown[] = []
    const room = noRoom()
    const left = await leftBy(async () => {
      const options = { workers: { disk: () => fullForNow(room) }, filesystem }
      const runtime = createRuntime(inVolume(volume, options))
      await sh(runtime, "sync")
      await runtime.filesystem.writeFile(NEW, encoder.encode(`${MARK}\n`))
      said.push(await codeOf(runtime.filesystem.sync()))
      Atomics.store(room, 0, Room.FREE)
      said.push(await codeOf(runtime.dispose()), await saved(volume, `cat ${NEW}`))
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
  ),
  {
    name: "a disk that needs longer than the limit in all, but not for one call, saves everything",
    right: [true, undefined, `${FILES}\n`, {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const options: RuntimeOptions = {
        workers: { disk: () => slowDisk(SLOW_MS) },
        filesystem: { shutdownTimeoutMs: LIMIT_MS },
      }
      const left = await leftBy(async () => {
        const runtime = createRuntime(inVolume("save-slow", options))
        await sh(runtime, "sync")
        for (let file = 0; file < FILES; file++)
          await runtime.filesystem.writeFile(`/work/${file}`, encoder.encode(MARK))
        const started = performance.now()
        const ended = await codeOf(runtime.dispose())
        said.push(performance.now() - started > LIMIT_MS, ended)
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
        const runtime = createRuntime(inVolume("save-never", { workers: { disk: fullDisk } }))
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
]
