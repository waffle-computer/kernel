/** A page changes its whole system while programs of the old one run, on a real disk, and erases a volume. */
import { images } from "../../../../../kernel/page/api/images.ts"
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { DASH, ENV, type PageCase, type Place, sleep, textOf } from "../case.ts"
import { errnoOf, inOwn } from "../files/cases.ts"
import { PATIENT } from "../patience.ts"
import {
  census,
  type Contents,
  lead,
  placeOf,
  publish,
  select,
  selected,
  wasDone,
} from "./generations.ts"

const LOOK_MS = 5
const SHELL = "/opt/bin/sh"
const encoder = new TextEncoder()
const inVolume = (name: string) => ({ filesystem: { storage: "opfs", name, ...PATIENT } }) as const

/** The folder of a system that has a shell and a file of its own. */
async function contents({ runtime }: Place, text: string): Promise<Contents> {
  return {
    "opt/bin/sh": new Uint8Array((await runtime.filesystem.readFile(DASH))!),
    "opt/lib/name": encoder.encode(`${text}\n`),
  }
}
/** What a program of the system that is chosen now says of it. */
async function nameIn({ runtime }: Place): Promise<string> {
  const { stdout, exit } = await runtime.run(
    SHELL,
    ["-c", "read name < /opt/lib/name; echo $name"],
    {
      env: ENV,
    },
  )
  return `${textOf(stdout.bytes)}${exit?.code}`
}
const bothOf = async (root: RootedFilesystem): Promise<string> =>
  JSON.stringify([await census(root, placeOf("one")), await census(root, placeOf("two"))])

/** Runs in the first system from before the change until after it, and reads the file that it has open. */
const STAYS =
  "exec 3< /opt/lib/name; : > /work/runs; while [ ! -e /work/go-on ]; do sleep .01; done; read old <&3; read new < /opt/lib/name; echo $old $new"

export const imagesCases: readonly PageCase[] = [
  {
    name: "one step changes the system for all new programs, another goes back, and a start finds the choice as it was",
    right: {
      first: "one\n0",
      stays: "one two\n",
      second: "two\n0",
      started: ["two", "committed", "two\n0", true],
      back: "one\n0",
      again: ["one", true, Errno.ESTALE, "one\n0", true],
    },
    async got(place) {
      await place.runtime.dispose()
      const options = inVolume(`images-${crypto.randomUUID()}`)
      const before = await inOwn(options, async (own) => {
        const { filesystem } = own.runtime
        const root = await filesystem.root("/")
        await publish(root, "one", await contents(own, "one"))
        await lead(root, "opt")
        await select(root, "one", "first")
        await publish(root, "two", await contents(own, "two"))
        const untouched = await bothOf(root)
        const first = await nameIn(own)
        const running = own.runtime.run(SHELL, ["-c", STAYS], { env: ENV })
        while (!(await filesystem.stat("/work/runs"))) await sleep(LOOK_MS)
        const { version: original } = await selected(root)
        const forward = await select(root, "two", "forward", original)
        const second = await nameIn(own)
        await filesystem.writeFile("/work/go-on", "")
        const stays = textOf((await running).stdout.bytes)
        return { untouched, original, forward, first, stays, second }
      })
      const { untouched, original, forward, ...told } = before
      const after = await inOwn(options, async (own) => {
        const root = await own.runtime.filesystem.root("/")
        const { id, version } = await selected(root)
        const isSame = (await bothOf(root)) === untouched
        const started = [id, await wasDone(root, "forward"), await nameIn(own), isSame]
        await select(root, "one", "back", version)
        return { started, back: await nameIn(own) }
      })
      const again = await inOwn(options, async (own) => {
        const root = await own.runtime.filesystem.root("/")
        const current = await selected(root)
        const replay = await select(root, "two", "forward", original)
        const stale = await errnoOf(select(root, "two", "later", original))
        const unchanged = JSON.stringify(await selected(root)) === JSON.stringify(current)
        const recorded = JSON.stringify(replay) === JSON.stringify(forward)
        return [
          current.id,
          recorded,
          stale,
          await nameIn(own),
          unchanged && (await bothOf(root)) === untouched,
        ]
      })
      return { ...told, ...after, again }
    },
  },
  {
    name: "a volume that a runtime has or that opens is not erased, and the name of none can be wrong",
    right: [Errno.EBUSY, "none", Errno.EINVAL, Errno.EINVAL, "kept"],
    async got(place) {
      await place.runtime.dispose()
      const name = `images-${crypto.randomUUID()}`
      const busy = await inOwn(inVolume(name), async ({ runtime }) => {
        await runtime.filesystem.writeFile("/work/file", "kept")
        return [
          await errnoOf(images.eraseCorrupt(name)),
          await errnoOf(images.eraseCorrupt(`${name}-not-there`)),
        ]
      })
      const opens = await errnoOf(images.eraseCorrupt(name))
      const nameless = await errnoOf(images.eraseCorrupt(""))
      const kept = await inOwn(inVolume(name), ({ runtime }) =>
        runtime.filesystem.readText("/work/file"),
      )
      return busy.concat(opens, nameless, kept)
    },
  },
  {
    name: "the disk Worker that erases comes from where the page says",
    right: ["none", "Error: disk Worker"],
    async got() {
      const eraseWith = (script: string): Promise<unknown> => {
        const workers = { disk: new URL(script, location.href) }
        return errnoOf(images.eraseCorrupt(`images-${crypto.randomUUID()}`, { workers }))
      }
      const missing = String(await eraseWith("/no-such-worker.js"))
      return [await eraseWith("/disk-worker.js?another"), missing.slice(0, 18)]
    },
  },
]
