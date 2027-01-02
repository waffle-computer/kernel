/** Folders with a root in a real browser: beside programs that run at the same time, on a real disk, and at the end. */
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { ENV, type PageCase, type Place, sleep, textOf } from "../case.ts"
import { errnoOf, inOwn, saved, settled } from "../files/cases.ts"
import { count } from "../files/leftovers.ts"

const RIVAL = "/usr/bin/rival"
const GO_ON = "/work/go-on"
const LOOK_MS = 5
/** Long enough for somebody who does not wait. */
const MOMENT_MS = 50
const WHOLE = { style: "flock", type: "exclusive" } as const
const encoder = new TextEncoder()
const visible = (operation: string) => ({ operation, durability: "visible" }) as const
const durable = (operation: string) => ({ operation, durability: "durable" }) as const

/** What `rival.c` prints when it is over. */
async function rival({ runtime }: Place, what: "swap" | "lock" | "look"): Promise<string> {
  const { stdout } = await runtime.run(RIVAL, [what], { env: ENV })
  return textOf(stdout.bytes)
}
async function until({ filesystem }: Runtime, path: string): Promise<void> {
  while (!(await filesystem.stat(path))) await sleep(LOOK_MS)
}
/** What `work` is after a moment. */
async function soon(work: Promise<string>): Promise<string> {
  return Promise.race([work, sleep(MOMENT_MS).then(() => "waits")])
}

/** What the page does to a file that has the name of a program of the system. */
const CHANGES: readonly ((root: RootedFilesystem, turn: number) => Promise<unknown>)[] = [
  (root, turn) => root.replaceFile("work/spot/dash", encoder.encode("mine"), visible(`${turn}`)),
  (root) => root.chmod("work/spot/dash", 0o777),
  (root) => root.setTimes("work/spot/dash", { mtimeNs: 1n }),
  (root) => root.rename("work/spot/dash", "work/spot/other"),
  (root) => root.mkdir("work/spot/new"),
  (root) => root.unlink("work/spot/other", { recursive: true }),
  (root) => root.unlink("work/spot/new", { recursive: true }),
  async (root) => {
    const file = await root.open("work/spot/dash", { access: "write", create: true })
    try {
      await file.write(encoder.encode("mine"))
    } finally {
      await file.close()
    }
  },
]
/** The page's folder is the real one or the program's link: what happens then is right, and nothing else. */
const EXPECTED: readonly unknown[] = [
  "none",
  Errno.EACCES,
  Errno.EEXIST,
  Errno.ELOOP,
  Errno.ENOENT,
  Errno.EPERM,
  // Somebody was quicker several times.
  Errno.EAGAIN,
  Errno.ESTALE,
]
const TURNS = 400
async function changeAll(root: RootedFilesystem): Promise<Set<unknown>> {
  const seen = new Set<unknown>()
  const isEnough = (turn: number): boolean =>
    turn >= TURNS && seen.has("none") && seen.has(Errno.EACCES)
  for (let turn = 0; !isEnough(turn); turn++)
    seen.add(await errnoOf(CHANGES[turn % CHANGES.length]!(root, turn)))
  return seen
}

export const rootedCases: readonly PageCase[] = [
  {
    name: "a shell can append after the page saves a file as the program user",
    right: ["edited\nappended\n", "", Errno.ESTALE],
    async got(place) {
      await place.sh("echo original > /work/note")
      const home = await place.runtime.filesystem.root("/work", {
        asUser: true,
        symlinks: "reject",
      })
      try {
        const { version, mode } = await home.stat("note")
        const saved = await home.replaceFile("note", encoder.encode("edited\n"), {
          ...visible("save"),
          mode,
          ifVersion: version,
        })
        const { err } = await place.sh("echo appended >> /work/note")
        const stale = await errnoOf(
          home.replaceFile("note", encoder.encode("lost"), {
            ...visible("retry"),
            ifVersion: saved.version,
          }),
        )
        return [textOf((await home.readFile("note")).bytes), err, stale]
      } finally {
        await home.close()
      }
    },
  },
  {
    name: "a program that keeps swapping a folder for a link leads the page to nothing of the system",
    right: ["swapped\n", [], true, true],
    async got(place) {
      const { filesystem } = place.runtime
      await place.sh("mkdir /work/spot")
      const root = await filesystem.root("/")
      const system = async (): Promise<string> => {
        const names: string[] = []
        for await (const page of root.readdir("usr/bin"))
          names.push(...page.map(({ name }) => textOf(name)))
        return JSON.stringify([
          names.toSorted(),
          (await root.stat("usr/bin/dash")).version,
          (await root.stat("usr/bin")).version,
        ])
      }
      const before = await system()
      const over = rival(place, "swap")
      const seen = await changeAll(root)
      await filesystem.writeFile(GO_ON, "")
      const said = await over
      const { out } = await place.sh("echo $((6*7))")
      const others = Array.from(seen).filter((errno) => !EXPECTED.includes(errno))
      return [said, others, (await system()) === before, out === "42\n"]
    },
  },
  {
    name: "programs and the page wait for each other's locks",
    right: [Errno.EAGAIN, "waits", "page", "waits", "has the range\n"],
    async got(place) {
      const { runtime } = place
      await runtime.filesystem.writeFile("/work/data", "0123456789")
      const root = await runtime.filesystem.root("/work")
      const file = await root.open("data", { access: "readwrite" })
      const over = rival(place, "lock")
      await until(runtime, "/work/locked")
      const refused = await errnoOf(file.lock(WHOLE))
      await file.lock({ style: "posix", type: "exclusive", start: 0n, length: 8n })
      const has = file.lock({ ...WHOLE, wait: true }).then(() => "page")
      const first = await soon(has)
      await runtime.filesystem.writeFile(GO_ON, "")
      const answer = await has
      const second = await soon(over)
      await file.close()
      return [refused, first, answer, second, await over]
    },
  },
  {
    name: "a program finds one whole file or the other while the page replaces it",
    right: ["all whole\n", 60],
    async got(place) {
      const { filesystem } = place.runtime
      const root = await filesystem.root("/work")
      const contents = ["a", "b", "c"].map((letter) => encoder.encode(letter.repeat(200_000)))
      await root.replaceFile("data", contents[0]!, visible("first"))
      const over = rival(place, "look")
      await until(place.runtime, "/work/looks")
      let turns = 0
      for (; turns < 60; turns++)
        await root.replaceFile("data", contents[turns % 3]!, visible(`${turns}`))
      await filesystem.writeFile(GO_ON, "")
      return [await over, turns]
    },
  },
  {
    name: "the next runtime knows what the last one replaced",
    right: [Errno.EEXIST, "committed", true, "new", "a link", "none", ["a", "b"]],
    async got({ runtime }) {
      await runtime.dispose()
      const options = saved()
      const ask = (root: RootedFilesystem) =>
        root.replaceFile("a", encoder.encode("old"), durable("install"))
      const { first, refused } = await inOwn(options, async ({ runtime: { filesystem } }) => {
        const root = await filesystem.root("/work")
        const { version } = await ask(root)
        await root.replaceFile("a", encoder.encode("new"), visible("newer"))
        // Fill the volume's 256 receipts before the refused write.
        for (let i = 2; i < 255; i++) await root.replaceSymlink("b", "a", visible(String(i)))
        await root.replaceSymlink("b", "a link", durable("link"))
        const options = { ...visible("refused"), exclusive: true }
        const refused = await errnoOf(root.replaceFile("a", encoder.encode("other"), options))
        await root.sync()
        return { first: version, refused }
      })
      return inOwn(options, async ({ runtime: { filesystem } }) => {
        const root = await filesystem.root("/work")
        const outcome = await root.reconcile("install")
        const { version } = await ask(root)
        return [
          refused,
          outcome.status,
          JSON.stringify(version) === JSON.stringify(first),
          await filesystem.readText("/work/a"),
          textOf(await root.readlink("b")),
          await errnoOf(filesystem.reconcile(root.volume, "link")),
          (await filesystem.listFiles("/work")).map((path) => path.slice(6)).toSorted(),
        ]
      })
    },
  },
  {
    name: "nothing is left of what was closed",
    right: {},
    async got(place) {
      const root = await place.runtime.filesystem.root("/work")
      const turn = async (): Promise<void> => {
        const file = await root.open("a", { access: "readwrite", create: true })
        const twin = await file.duplicate()
        await twin.lock(WHOLE)
        const stage = await root.stageFile()
        await stage.write(encoder.encode("x"))
        await Promise.all([file.close(), twin.close(), stage.abort()])
        await root.unlink("a")
      }
      // The first one makes what the page needs for all of them.
      await turn()
      return place.left(async () => {
        for (let turns = 0; turns < 10; turns++) await turn()
        await root.close()
      })
    },
  },
  {
    name: "nothing is left after the end, although everything was open",
    right: { workers: 0, timers: 0, files: 0, waited: Errno.EINTR },
    async got({ runtime }) {
      await runtime.dispose()
      const counting = count()
      try {
        return await inOwn(saved(), async (own) => {
          const { filesystem } = own.runtime
          await filesystem.ready()
          const before = own.counts().files
          const root = await filesystem.root("/work")
          const open = () => root.open("file", { access: "readwrite", create: true })
          const [file, other] = [await open(), await open()]
          await file.duplicate()
          await file.lock(WHOLE)
          const waiting = errnoOf(other.lock({ ...WHOLE, wait: true }))
          await root.openRevision("file")
          await (await root.stageFile()).write(encoder.encode("never wanted"))
          await root.readdir(".")[Symbol.asyncIterator]().next()
          const running = root.replaceFile("last", new Uint8Array(700 * 1024), durable("last"))
          await own.runtime.dispose()
          await running
          const files = Math.max(0, own.counts().files - before)
          return { ...(await settled(counting)), files, waited: await waiting }
        })
      } finally {
        counting.stop()
      }
    },
  },
]
