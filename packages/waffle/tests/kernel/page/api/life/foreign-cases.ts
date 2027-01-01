/**
 * Workers with other Web Locks than their page, as Chromium gives them to an old page once the site's data was cleared. They are the
 * kernel's own, and only their locks have other names here. The page can't see whether such a Worker lives, so it has to refuse it.
 */
import { OtherLocks } from "../../../../../kernel/page/needs-reload.ts"
import { type PageView, pageView } from "../../../../../kernel/page/api/life/parking.ts"
import type { PageCase } from "../case.ts"
import { sh } from "./in-page.ts"
import { inVolume, leftBy, withRuntime } from "./tools.ts"

const REFUSED = new OtherLocks().message
const KINDS = { program: "/worker.js", disk: "/disk-worker.js" } as const
type Kind = keyof typeof KINDS

export function foreignWorker(path: string): Worker {
  const script = `
    import ${JSON.stringify(new URL(path, location.href).href)}
    const { request } = LockManager.prototype
    LockManager.prototype.request = function (name, ...more) {
      return request.call(this, "foreign-" + name, ...more)
    }`
  const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
  return new Worker(url, { type: "module" })
}
/** Nobody looks at it from the start, and the browser lets it go on. */
const hidden = (): PageView => ({
  listen: () => () => {},
  ...pageView(),
  isHidden: () => true,
  isStoppedWhenHidden: () => false,
})
async function refusal(kind: Kind, view?: PageView): Promise<readonly unknown[]> {
  const volume = `life-foreign-${kind}`
  const workers = { [kind]: () => foreignWorker(KINDS[kind]) }
  let said = "it started"
  const left = await leftBy(() =>
    withRuntime(
      inVolume(volume, { workers }),
      async (runtime) => {
        const starting = runtime.filesystem.ready().then(() => sh(runtime, "true"))
        said = await starting.then(() => said, String)
      },
      undefined,
      view,
    ),
  )
  // Whoever comes next has the volume at once.
  const next = await withRuntime(inVolume(volume), (runtime) => sh(runtime, "ls /work"))
  return [said.includes(REFUSED) || said, left, next]
}
export const foreignCases: readonly PageCase[] = [
  {
    name: "a page refuses Workers that have other Web Locks, also while nobody looks at it",
    right: [
      [true, {}, ""],
      [true, {}, ""],
      [true, {}, ""],
      [true, {}, ""],
    ],
    async got(place) {
      await place.runtime.dispose()
      return [
        await refusal("program"),
        await refusal("program", hidden()),
        await refusal("disk"),
        await refusal("disk", hidden()),
      ]
    },
  },
]
