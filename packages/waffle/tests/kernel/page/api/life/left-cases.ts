/** How a page gives its volume to others when somebody leaves it, or comes back, before it is done with the last step. */
import { Sight } from "../../../../../kernel/page/api/life/parking.ts"
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import { joinWorkspace } from "../../../../../kernel/page/api/tabs.ts"
import type { RuntimeStartupStage } from "../../../../../vfs/shared/startup-stage.ts"
import type { Runtime } from "../../../../../runtime.ts"
import type { PageCase } from "../case.ts"
import { describeLastDisk } from "../last-disk.ts"
import { codeOf, openBeside, ownVolume, sh, volumeLock } from "./in-page.ts"
import {
  encoder,
  Eyes,
  fullDisk,
  inVolume,
  isInLine,
  isVolumeFree,
  lateDisk,
  leftBy,
  MARK,
  printed,
  slowDisk,
  timelessDisk,
  until,
  whenDiskHangs,
  withRuntime,
} from "./tools.ts"

const HIDDEN = "Error: The page was hidden while its persistent filesystem was opening"

/** Why the start is over, and whether others can have the volume then. */
async function leaveAt(moment: RuntimeStartupStage): Promise<unknown[]> {
  const volume = "life-left-early"
  const eyes = new Eyes()
  const options = inVolume(volume, {
    workspaceOwnership: { park: "never" },
    onStartupStage: (stage) => {
      if (stage === moment) setTimeout(() => eyes.see(Sight.Left))
    },
  })
  const work = async ({ filesystem }: { filesystem: { ready(): Promise<void> } }) => {
    const how = await filesystem.ready().then(() => "ready", String)
    return [how, await until(() => isVolumeFree(volume))]
  }
  return withRuntime(options, work, undefined, eyes)
}

/** Report the same observation that ended the wait, including the actual lines on failure. */
async function describeClosedDisk(): Promise<string> {
  let lines: readonly string[] = []
  const closed = await until(() => {
    lines = describeLastDisk()
    return lines[0]!.includes("file CLOSED")
  })
  const volume = lines[0]!
  const worker = lines.at(-1)!
  if (!closed) throw new Error(`Timed out waiting for CLOSED. Got ${volume} and ${worker}`)
  if (!worker.startsWith("disk Worker: doing "))
    throw new Error(`Missing disk Worker activity. Got ${volume} and ${worker}`)
  return volume.split(", ", 3).join(", ")
}

export const leftCases: readonly PageCase[] = [
  {
    name: "a page that is left while its runtime starts gives its volume away, also if it keeps it when hidden",
    right: [HIDDEN, true, HIDDEN, true, {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(async () => {
        said.push(...(await leaveAt("lock-acquired")), ...(await leaveAt("storage-ready")))
      })
      return said.concat(left)
    },
  },
  {
    name: "a page that is hidden once more before it has its volume back leaves the line for it",
    right: [true, true, "before\nafter\n"],
    async got(place) {
      await place.runtime.dispose()
      const volume = "life-hidden-twice"
      const eyes = new Eyes()
      return withRuntime(
        inVolume(volume),
        async (runtime) => {
          await sh(runtime, "echo before >/work/file")
          eyes.see(Sight.Hidden)
          const giveBack = await ownVolume(volume)
          eyes.see(Sight.Visible)
          const wasInLine = await until(() => isInLine(volume))
          eyes.see(Sight.Hidden)
          const hasLeft = await until(async () => !(await isInLine(volume)))
          giveBack()
          eyes.see(Sight.Visible)
          const text = await sh(runtime, "echo after >>/work/file; sync; cat /work/file")
          return [wasInLine, hasLeft, text]
        },
        undefined,
        eyes,
      )
    },
  },
  {
    name: "a page that ends just after it has left the line for its volume leaves it free for the next start",
    right: [true, MARK],
    async got(place) {
      await place.runtime.dispose()
      const volume = "life-left-line"
      const eyes = new Eyes()
      const disk = new BroadcastChannel(MARK)
      const says = (): Promise<unknown> =>
        new Promise((resolve) => disk.addEventListener("message", resolve, { once: true }))
      await withRuntime(
        inVolume(volume, { workers: { disk: lateDisk } }),
        async ({ filesystem }) => {
          await filesystem.writeFile("/work/file", encoder.encode(MARK))
          eyes.see(Sight.Hidden)
          await until(() => isVolumeFree(volume))
          const opening = says()
          eyes.see(Sight.Visible)
          await opening
          eyes.see(Sight.Hidden)
          const busy = says()
          disk.postMessage("hidden")
          await busy
        },
        undefined,
        eyes,
      )
      const isFree = await isVolumeFree(volume)
      disk.close()
      return [isFree, await printed(volume, "cat /work/file")]
    },
  },
  {
    name: "a page that is seen again during its last save keeps its volume, although another one waits for it",
    right: [false, "before\nafter\n", true],
    async got(place) {
      await place.runtime.dispose()
      const volume = "life-last-save"
      const eyes = new Eyes()
      let hasOther = false
      const said = await withRuntime(
        inVolume(volume, { workers: { disk: slowDisk } }),
        async (runtime) => {
          await sh(runtime, "echo before >/work/file; sync")
          void navigator.locks.request(volumeLock(volume), () => void (hasOther = true))
          await until(() => isInLine(volume))
          const saving = whenDiskHangs()
          await runtime.filesystem.writeFile("/work/marked", encoder.encode(MARK))
          eyes.see(Sight.Hidden)
          await saving
          eyes.see(Sight.Visible)
          const text = await sh(runtime, "echo after >>/work/file; sync; cat /work/file")
          return [hasOther, text]
        },
        undefined,
        eyes,
      )
      return said.concat(await until(() => hasOther))
    },
  },
  {
    name: "a page that is stopped during its last save gives its volume away without it, and saves the rest once it is back",
    right: [true, "lost\n", MARK],
    async got(place) {
      await place.runtime.dispose()
      const volume = "life-stopped"
      const eyes = new Eyes(0)
      return withRuntime(
        inVolume(volume, { workers: { disk: slowDisk } }),
        async (runtime) => {
          await sh(runtime, "sync")
          const saving = whenDiskHangs()
          await runtime.filesystem.writeFile("/work/marked", encoder.encode(MARK))
          await saving
          eyes.see(Sight.Left)
          eyes.see(Sight.Stopped)
          const isFree = await until(() => isVolumeFree(volume))
          const other = await openBeside()
          await other.life.begin(inVolume(volume))
          const found = await other.life.sh("cat /work/marked 2>/dev/null || echo lost")
          await other.life.end()
          other.close()
          eyes.see(Sight.Resumed)
          eyes.see(Sight.Restored)
          return [isFree, found, await sh(runtime, "sync; cat /work/marked")]
        },
        undefined,
        eyes,
      )
    },
  },
  {
    name: "what is written while a hidden page saves for the last time is saved too, before others get its volume",
    right: [true, undefined, MARK, "late"],
    async got(place) {
      await place.runtime.dispose()
      const volume = "life-saved-once-more"
      const eyes = new Eyes()
      const runtime = createRuntime(
        inVolume(volume, { workers: { disk: timelessDisk } }),
        undefined,
        eyes,
      )
      const { filesystem } = runtime
      await filesystem.ready()
      const saving = whenDiskHangs()
      await filesystem.writeFile("/work/marked", encoder.encode(MARK))
      eyes.see(Sight.Hidden)
      await saving
      await filesystem.writeFile("/work/late", encoder.encode("late"))
      const isFree = await until(() => isVolumeFree(volume))
      // It would say so if something was lost.
      const why = await codeOf(runtime.dispose())
      const found = [
        await printed(volume, "cat /work/marked"),
        await printed(volume, "cat /work/late || echo lost"),
      ]
      return [isFree, why, ...found]
    },
  },
  {
    name: "what the runner hears of a case that hangs names the volume of its own runtime, and what its disk Worker does",
    right: "volume life-described: file CLOSED, hold HEARD, DISK_GONE 0",
    async got(place) {
      await place.runtime.dispose()
      const volume = "life-described"
      const eyes = new Eyes()
      return withRuntime(
        inVolume(volume),
        async ({ filesystem }) => {
          await filesystem.ready()
          eyes.see(Sight.Hidden)
          return describeClosedDisk()
        },
        undefined,
        eyes,
      )
    },
  },
  {
    name: "a tab that leaves its workspace while the disk is full says that not all files are saved",
    right: ["OWNER_LOST", "ended", true],
    async got(place) {
      await place.runtime.dispose()
      const volume = "life-left-full"
      const ready = Promise.withResolvers<Runtime>()
      const presence = joinWorkspace(volume, {
        async start({ signal, onStartupStage }) {
          const runtime = createRuntime(
            inVolume(volume, {
              workers: { disk: fullDisk },
              // It never takes the file, so more time changes nothing.
              filesystem: { shutdownTimeoutMs: 300 },
              workspaceOwnership: { onBusy: "wait", signal },
              onStartupStage,
            }),
          )
          await runtime.filesystem.ready()
          ready.resolve(runtime)
          return runtime
        },
      })
      const runtime = await ready.promise
      await runtime.filesystem.writeFile("/work/new", encoder.encode(MARK))
      const why = await codeOf(presence.leave())
      return [why, presence.state.role, await until(() => isVolumeFree(volume))]
    },
  },
]
