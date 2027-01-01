/** File systems beside the root in a real browser, with real programs in them and a real disk below. */
import type { MountSpec } from "../../../../../kernel/page/types/mounts.ts"
import type { Runtime, RuntimeOptions } from "../../../../../runtime.ts"
import type { PageCase } from "../case.ts"
import { errnoOf, inOwn, saved } from "../files/cases.ts"
import { openBeside, sh } from "../life/in-page.ts"
import { inStep, STEP_MS, until, withRuntime } from "../life/tools.ts"

const MIB = 1024 * 1024
const decoder = new TextDecoder()
const ZONES = ["Asia/Tokyo", "America/New_York", "Europe/Paris", "UTC"]
/** What each of these has. */
const ZONE_BYTES = "213\n1744\n1105\n111\n"
/** What `fills-mount` says, and then what a saved file has. */
const FULL = [
  "4096 files at the most: No space left on device\nas many as were free, then 0\n",
  "saved\n",
]

export const mountCases: readonly PageCase[] = [
  {
    name: "programs write where they always may, and move files from there",
    right: ["x\ny\nz\n", ["app"], [0o755, 0o1777]],
    async got(place) {
      const { filesystem } = place.runtime
      const { out } = await place.sh(
        "echo x > /tmp/a && echo y > /dev/shm/b && mkdir /run/app && echo z > /run/app/c && mv /tmp/a /dev/shm/b /run/app/c /work && cat /work/a /work/b /work/c",
      )
      const stats = await Promise.all(["/run", "/dev/shm"].map((path) => filesystem.stat(path)))
      const inRun = await filesystem.lookup("/run")
      const names = inRun?.kind === "dir" ? Array.from(inRun.children.keys()) : []
      return [out, names, stats.map((stat) => stat?.mode)]
    },
  },
  {
    name: "a mount hides a directory for programs, and stays as long as one is in it",
    right: [true, "above\n", 16, "none", "below\n"],
    async got(place) {
      const { filesystem, mounts } = place.runtime
      await filesystem.writeFile("/work/dir/file", "below\n")
      const { id } = await mounts.mount({ at: "/work/dir", type: "tmpfs" })
      const ending = new AbortController()
      const running = place.sh("cd /work/dir; echo above > file; echo > ready; read line", {
        stdin: new ReadableStream({
          start: (input) => ending.signal.addEventListener("abort", () => input.close()),
        }),
      })
      const isReady = await until(
        async () => (await filesystem.stat("/work/dir/ready")) !== undefined,
      )
      const above = await filesystem.readText("/work/dir/file")
      const busy = await errnoOf(mounts.unmount(id))
      ending.abort()
      await running
      const free = await errnoOf(mounts.unmount(id))
      return [isReady, above, busy, free, (await place.sh("cat /work/dir/file")).out]
    },
  },
  {
    name: "nobody takes the time zones away, which are no mount of the page",
    right: [false, true, ["2"], "TZif"],
    async got(place) {
      const { filesystem, mounts } = place.runtime
      await filesystem.ready()
      const own = mounts.list()
      const isListed = own.some(({ at }) => decoder.decode(at).startsWith("/usr"))
      const known = new Set(own.map(({ id }) => id))
      const ids = Array.from({ length: 20 }, (_, at) => `mnt-${at}`).filter((id) => !known.has(id))
      const answers = await Promise.all(ids.map((id) => errnoOf(mounts.unmount(id))))
      const { out } = await place.sh("head -c 4 /usr/share/zoneinfo/Asia/Tokyo")
      return [isListed, ids.length > 0, Array.from(new Set(answers.map(String))), out]
    },
  },
  {
    name: "what is saved comes back, and files in memory do not",
    right: ["/ diskfs", "kept", "none"],
    async got({ runtime }) {
      await runtime.dispose()
      const options = saved()
      await inOwn(options, async ({ runtime: { filesystem } }) => {
        await filesystem.writeFile("/run/file", "x")
        await filesystem.writeFileDurable("/work/file", "kept")
      })
      return inOwn(options, async ({ runtime: { filesystem, mounts } }) => {
        const kept = await filesystem.readText("/work/file")
        const [root] = mounts.list()
        const lost = (await filesystem.readText("/run/file")) ?? "none"
        return [`${decoder.decode(root!.at)} ${root!.type}`, kept, lost]
      })
    },
  },
  {
    name: "/tmp is on the saved disk, and empty at each start",
    right: ["old\nold\n", 0o1777, "", "none", "old\n", "moved"],
    async got({ runtime }) {
      await runtime.dispose()
      const options = saved()
      const first = await inOwn(options, async (own) => {
        const { filesystem } = own.runtime
        await own.sh("mkdir /tmp/dir && echo old > /tmp/dir/file")
        const root = await filesystem.root("/")
        await root.link("tmp/dir/file", "work/also")
        await filesystem.writeFile("/tmp/plain", "moved")
        await filesystem.move("/tmp/plain", "/work/plain")
        await filesystem.writeFileDurable("/tmp/last", "x")
        return (await own.sh("cat /tmp/dir/file /work/also")).out
      })
      return inOwn(options, async (own) => {
        const { filesystem } = own.runtime
        const mode = (await filesystem.stat("/tmp"))?.mode
        const old = (await filesystem.readText("/tmp/last")) ?? "none"
        const names = (await own.sh("ls -A /tmp")).out
        const also = (await own.sh("cat /work/also")).out
        return [first, mode, names, old, also, await filesystem.readText("/work/plain")]
      })
    },
  },
  {
    name: "a tab that takes a volume over finds an empty /tmp",
    right: ["there", "none"],
    async got({ runtime }) {
      await runtime.dispose()
      const options = saved()
      const other = await openBeside()
      const theirs = other.life.createRuntime(options)
      await theirs.filesystem.writeFileDurable("/tmp/theirs", "there")
      const before = await theirs.filesystem.readText("/tmp/theirs")
      other.close()
      const next: RuntimeOptions = { ...options, workspaceOwnership: { onBusy: "wait" } }
      return withRuntime(next, async ({ filesystem }) => [
        before,
        (await filesystem.readText("/tmp/theirs")) ?? "none",
      ])
    },
  },
  {
    // The socket on the disk shows that the first page has saved what its service made.
    name: "a service listens again in /run after its page was closed without an end",
    right: [true, "/run/service.sock: listens\n/work/service.sock: Address in use\n"],
    limitMs: 4 * STEP_MS,
    async got({ runtime }) {
      await runtime.dispose()
      const options = saved()
      const other = await openBeside()
      const theirs = other.life.createRuntime(options)
      const service = "service stay /run/service.sock /work/service.sock"
      // It ends with its page, and nobody hears of that.
      void sh(theirs, service).catch(() => undefined)
      const { filesystem } = theirs
      await inStep("the first page's start", filesystem.ready())
      const isThere = async (): Promise<boolean> =>
        (await filesystem.stat("/work/ready")) !== undefined
      const isReady = await inStep("the first page's service", until(isThere, STEP_MS))
      await inStep("the first page's save", filesystem.writeFileDurable("/work/saved", ""))
      other.close()
      const next: RuntimeOptions = { ...options, workspaceOwnership: { onBusy: "wait" } }
      const again = "service /run/service.sock /work/service.sock"
      const answer = withRuntime(next, async (own) => [isReady, await sh(own, again)])
      return inStep("the next page", answer)
    },
  },
  {
    // More than what the cache has for them, so the disk's Worker keeps a part.
    name: "all files in memory share the budget, and it is as much as was said",
    right: ["none", 28, "none", 28, "none", "none", 28, "none", 28, "none"],
    async got({ runtime }) {
      await runtime.dispose()
      const inBudget = (
        mib: number,
        work: (own: Runtime) => Promise<unknown[]>,
      ): Promise<unknown[]> =>
        inOwn({ ...saved(), filesystemBudget: { tmpfsBytes: mib * MIB } }, ({ runtime: own }) =>
          work(own),
        )
      const large = await inBudget(12, async ({ filesystem }) => {
        const write = (path: string, mib: number): Promise<unknown> =>
          errnoOf(filesystem.writeFile(path, new Uint8Array(mib * MIB).fill(1)))
        return [
          await write("/run/most", 7),
          await write("/dev/shm/much", 5),
          await write("/dev/shm/rest", 4),
          await write("/run/more", 1),
          await write("/work/on-disk", 16),
        ]
      })
      // Less than what the cache has for them. The pages that say where contents are count too, so no sum is the budget itself.
      const small = await inBudget(5, async ({ filesystem }) => {
        const write = (path: string, mib: number): Promise<unknown> =>
          errnoOf(filesystem.writeFile(path, new Uint8Array(mib * MIB).fill(1)))
        return [
          await write("/run/most", 3),
          await write("/dev/shm/much", 3),
          await write("/dev/shm/rest", 1),
          await write("/run/more", 2),
          await write("/work/on-disk", 16),
        ]
      })
      return large.concat(small)
    },
  },
  {
    name: "without a saved workspace the budget is for / and /run together, however large it is",
    right: ["4\n4\n", "none", "none", 28, 28, "none", "large", "none", "works\n"],
    async got({ runtime }) {
      await runtime.dispose()
      const inBudget = <T>(tmpfsBytes: number, work: (own: Runtime) => Promise<T>): Promise<T> =>
        inOwn({ filesystemBudget: { tmpfsBytes } }, ({ runtime: own }) => work(own))
      const sizes = "fills-mount / /run"
      const writeIn =
        ({ filesystem }: Runtime) =>
        (path: string, mib: number): Promise<unknown> =>
          errnoOf(filesystem.writeFile(path, new Uint8Array(mib * MIB).fill(1)))
      const small = await inBudget(4 * MIB, async (own) => {
        const write = writeIn(own)
        const all = [
          await sh(own, sizes),
          await write("/work/most", 2),
          // The system itself has a few files.
          await write("/run/much", 1.5),
          await write("/run/rest", 1),
          await write("/work/more", 1),
        ]
        await own.filesystem.remove("/work/most")
        return all.concat(await write("/run/again", 1.5))
      })
      const large = await inBudget(Number.MAX_SAFE_INTEGER, async (own) => {
        const blocks = (await sh(own, sizes)).trim().split("\n").map(Number)
        const isLarge = blocks.length === 2 && blocks.every((count) => count > 2 ** 22)
        return [isLarge ? "large" : blocks, await writeIn(own)("/work/file", 20)]
      })
      // Not even enough for what the system itself writes. It starts all the same.
      return small.concat(large, await inBudget(1, (own) => sh(own, "echo works")))
    },
  },
  {
    name: "programs read time zones whatever the budget is, also when another one has filled it",
    right: [ZONE_BYTES, ZONE_BYTES, ZONE_BYTES, ZONE_BYTES],
    async got({ runtime }) {
      await runtime.dispose()
      const sizes = `for zone in ${ZONES.join(" ")}; do cat /usr/share/zoneinfo/$zone | wc -c; done`
      const budgets = [0, 1, 4096, MIB]
      const all: string[] = []
      for (const tmpfsBytes of budgets)
        await inOwn({ ...saved(), filesystemBudget: { tmpfsBytes } }, async ({ runtime: own }) => {
          await sh(own, "cat /dev/zero > /dev/shm/all 2> /dev/null; true")
          all.push(await sh(own, sizes))
        })
      return all
    },
  },
  {
    name: "a program can fill /run or a mounted /tmp with files, and the saved ones keep their room",
    right: FULL.concat(FULL),
    async got({ runtime }) {
      await runtime.dispose()
      const fill = (dir: string, options: RuntimeOptions): Promise<string[]> =>
        inOwn(options, async ({ runtime: own }) => {
          const said = await sh(own, `fills-mount ${dir}`)
          return [
            said,
            await sh(own, "mkdir /work/new; echo saved > /work/new/file; cat /work/new/file"),
          ]
        })
      const inRun = await fill("/run", saved())
      const mounts: MountSpec[] = [
        { at: "/", type: "diskfs" },
        { at: "/tmp", type: "tmpfs", rootMode: 0o1777 },
      ]
      return inRun.concat(await fill("/tmp", { ...saved(), mounts }))
    },
  },
  {
    name: "a directory that is held open keeps its mount, until it is released",
    right: [16, "none"],
    async got({ runtime: { filesystem, mounts } }) {
      const { id } = await mounts.mount({ at: "/held", type: "tmpfs", createMountPoint: true })
      const lease = await filesystem.directoryHandle("/held")
      const held = await errnoOf(mounts.unmount(id))
      lease.release()
      return [held, await errnoOf(mounts.unmount(id))]
    },
  },
]
