/** What programs find in `/etc` and among the time zones, also on a volume that has something of its own there. */
import { AsRoot } from "../../../../../kernel/page/own/as-root.ts"
import { OpenFlag, ROOT_INO } from "../../../core.ts"
import { type PageCase, Place } from "../case.ts"
import { sh } from "./in-page.ts"
import { inVolume } from "./tools.ts"

const ZONE_CALLS = "/usr/bin/zone-calls"
const [HOSTS, LOCALTIME] = ["/etc/hosts", "/etc/localtime"] as const
const LOOK = `head -n 1 ${HOSTS}; head -c 4 ${LOCALTIME}; echo`
const USUAL = "127.0.0.1\tlocalhost\nTZif\n"
/** Many of these lead to the folder where they begin. */
const FAR = `/tmp/${"./".repeat(1500)}`
const TIMEZONE = "Asia/Tokyo"

/** No program may change `/etc`, so this does it as somebody who made the volume. */
class Owner extends AsRoot {
  async write(path: string, text: string): Promise<void> {
    const bytes = new TextEncoder().encode(text)
    const flags = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.TRUNC
    const open = (): number => this.files.open(ROOT_INO, path, flags, 0o644)
    await this.using(path, open, (handle) =>
      this.act(path, () => this.files.write(handle, bytes, 0)),
    )
  }
  async remove(path: string): Promise<void> {
    await this.act(path, () => this.files.unlink(ROOT_INO, path))
  }
  async move(from: string, to: string): Promise<void> {
    await this.act(from, () => this.files.rename(ROOT_INO, from, ROOT_INO, to))
  }
  async link(target: string, path: string): Promise<void> {
    await this.act(path, () => this.files.symlink(target, ROOT_INO, path))
  }
}
/** Each step has a runtime of its own on the volume, and says what programs see there before it changes something. */
async function oneByOne(
  volume: string,
  steps: readonly ((owner: Owner) => Promise<void>)[],
): Promise<string[]> {
  const seen: string[] = []
  for (const step of steps) {
    const place = new Place({ ...inVolume(volume), timezone: TIMEZONE })
    try {
      seen.push(await sh(place.runtime, LOOK))
      await step(new Owner(place.files))
    } finally {
      await place.runtime.dispose()
    }
  }
  return seen
}
const nothing = async (): Promise<void> => {}

export const nameCases: readonly PageCase[] = [
  {
    name: "a file of the volume goes before the page's, which comes back once that is gone",
    right: [USUAL, "mine\nhere\n", USUAL],
    async got({ runtime }) {
      await runtime.dispose()
      const clear = async (owner: Owner): Promise<void> => {
        await owner.remove(HOSTS)
        await owner.remove(LOCALTIME)
      }
      return oneByOne("names-own", [
        async (owner) => {
          await clear(owner)
          await owner.write(HOSTS, "mine\n")
          await owner.write(LOCALTIME, "here")
        },
        clear,
        nothing,
      ])
    },
  },
  {
    name: "an /etc that is missing or a link has the page's files after the next start",
    right: [USUAL, USUAL, USUAL],
    async got({ runtime }) {
      await runtime.dispose()
      return oneByOne("names-moved", [
        (owner) => owner.move("/etc", "/etc.old"),
        async (owner) => {
          await owner.move("/etc", "/work/real")
          await owner.link("/work/real", "/etc")
          await owner.remove("/work/real/hosts")
          await owner.remove("/work/real/localtime")
        },
        nothing,
      ])
    },
  },
  {
    name: "links that are longer than one path together lead to the files in /etc",
    right: USUAL,
    async got(place) {
      await place.runtime.filesystem.ready()
      const owner = new Owner(place.files)
      await owner.link("/etc", "/tmp/near")
      await owner.link(`${FAR}near`, "/tmp/far")
      await owner.link(`${FAR}far`, "/tmp/farther")
      return sh(place.runtime, LOOK.replaceAll("/etc", "/tmp/farther"))
    },
  },
  {
    name: "a new program has the open zone of the computer, and what was read of it",
    right: "Zif",
    got: ({ runtime }) =>
      sh(runtime, `exec 7<${LOCALTIME}; head -c 1 <&7 >/dev/null; sh -c 'head -c 3 <&7'`),
  },
  {
    name: "whoever watches the time zones hears nothing when others read one again",
    right: "watched: 1 1\nread: 1 1\nheard: -1\nended: 0 0\n",
    got: ({ runtime }) =>
      sh(
        runtime,
        `cat /usr/share/zoneinfo/UTC /usr/share/zoneinfo/Asia/Tokyo >/dev/null; ${ZONE_CALLS} watching`,
      ),
  },
  {
    name: "a descriptor for the path of the computer's zone says what it is, and reads nothing",
    right:
      "the zone: 1\na link: 1\nstatfs: 0 0 0\nread: -1 Bad file descriptor\nagain: 1\nas a folder: -1 Not a directory\n",
    async got(place) {
      await place.runtime.dispose()
      const { runtime } = new Place({ timezone: TIMEZONE })
      try {
        return await sh(runtime, `${ZONE_CALLS} path`)
      } finally {
        await runtime.dispose()
      }
    },
  },
]
