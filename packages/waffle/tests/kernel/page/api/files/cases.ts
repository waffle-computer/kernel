/** The page's files in a real browser: with real programs beside them, on a real disk, and what is left at the end. */
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { VfsErrnoError } from "../../../../../vfs/errno.ts"
import { DASH, ENV, type PageCase, Place, sleep, textOf } from "../case.ts"
import { count, type Counting } from "./leftovers.ts"
import { PATIENT } from "../patience.ts"

const KIB = 1024
/** More than the shared pages have room for. */
const LARGE = 40 << 20
const SETTLE_LOOKS = 100
const LOOK_MS = 20
const encoder = new TextEncoder()
/** Alone, and two at a time on files of their own, so that they push each other's pages out. */
const CHANGED_AHEAD = `
changed-ahead alone
changed-ahead one & changed-ahead other
wait`
const ALL_RIGHT = "right, 1228 changes\n".repeat(3)
/** Two folders of a large package beside an open file, and then a folder with more names than both. */
const MANY_NAMES = `
fill() { i=0; while [ $i -lt $1 ]; do : >$2/f$i || exit; i=$((i+1)); done; }
seen() { ls $1 | wc -l; }
mkdir -p one up/in other
fill 1900 up; fill 1900 up/in; seen up/in
fill 300 other; exec 3<other/f0; seen up/in; seen up
exec 3<&-; seen up/in
fill 4200 one; seen one`

/** A workspace that no other case has. */
export const saved = (more: RuntimeOptions["filesystem"] = {}): RuntimeOptions => ({
  filesystem: { storage: "opfs", name: `files-${crypto.randomUUID()}`, ...PATIENT, ...more },
})
/** Runs `work` in a runtime of its own. A page has only one at a time, so the case's ends first. */
export async function inOwn<T>(
  options: RuntimeOptions,
  work: (own: Place) => Promise<T>,
): Promise<T> {
  const own = new Place(options)
  try {
    return await work(own)
  } finally {
    await own.runtime.dispose()
  }
}
export const errnoOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => "none",
    (error: unknown) => (error instanceof VfsErrnoError ? error.errno : String(error)),
  )
async function digest(bytes: Uint8Array | undefined): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes ?? []))
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("")
}
const random = (length: number): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(length)
  for (let at = 0; at < length; at += 64 * KIB)
    crypto.getRandomValues(bytes.subarray(at, at + 64 * KIB))
  return bytes
}
export async function settled(counting: Counting): Promise<Counting["left"]> {
  for (let look = 0; look < SETTLE_LOOKS; look++) {
    const { workers, timers } = counting.left
    if (workers + timers === 0) break
    await counting.unseen(() => sleep(LOOK_MS))
  }
  return counting.left
}

export const filesCases: readonly PageCase[] = [
  {
    name: "a command finds a script that the page began to write just before, as its first call",
    right: ["here\n", 0],
    async got({ runtime }) {
      const writing = runtime.filesystem.writeFile("/tmp/first", "echo here\n")
      const { stdout, exit } = await runtime.run(DASH, ["/tmp/first"], { env: ENV })
      await writing
      return [textOf(stdout.bytes), exit?.status]
    },
  },
  {
    name: "without storage a sync is over at once, also when a Worker keeps large files",
    right: [["volatile"], ["volatile"], "ready"],
    async got({ runtime }) {
      await runtime.dispose()
      return inOwn({}, async ({ runtime: { filesystem } }) => {
        const kinds = async (): Promise<unknown> =>
          Array.from(new Set((await filesystem.sync()).map(({ kind }) => kind)))
        await filesystem.writeFile("/tmp/small", "x")
        const before = await kinds()
        await filesystem.writeFile("/tmp/large", new Uint8Array(LARGE))
        return [before, await kinds(), filesystem.state.status]
      })
    },
  },
  {
    // Nobody but its owner can use this one.
    name: "programs and the page see each other's files",
    right: ["from the page\nfrom sh\n-rw-------\n", "from sh\n", ["a", "b", "dir/c"], 420],
    async got(place) {
      const { filesystem } = place.runtime
      await filesystem.writeFile("/work/a", "from the page\n", { mode: 0o600 })
      const { out } = await place.sh(
        "echo from sh >> /work/a; cat /work/a; ls -l /work/a | { read mode rest; echo $mode; }; echo from sh > /work/b",
      )
      await place.sh("mkdir /work/dir; cp /work/b /work/dir/c")
      const names = (await filesystem.listFiles("/work")).map((path) => path.slice(6)).toSorted()
      const text = await filesystem.readText("/work/dir/c")
      return [out, text, names, (await filesystem.stat("/work/b"))?.mode]
    },
  },
  {
    name: "a program from the system's image has its bytes for the page too",
    right: [[0, 0x61, 0x73, 0x6d], true],
    async got({ runtime: { filesystem } }) {
      const bytes = await filesystem.readFile("/usr/bin/dash")
      const stat = await filesystem.stat("/usr/bin/dash")
      return [Array.from(bytes!.subarray(0, 4)), bytes!.length === stat!.size]
    },
  },
  {
    name: "saved files are there in the next runtime, whole and with their modes",
    right: [true, "small", 0o600, ["durable", "volatile"], ["ready", "disposed"]],
    async got({ runtime }) {
      await runtime.dispose()
      const states: string[] = []
      const options = saved()
      const large = random(3000 * KIB + 1)
      const kinds = await inOwn(options, async ({ runtime: { filesystem } }) => {
        filesystem.onStateChange = ({ status }) => void states.push(status)
        await filesystem.writeFile("/work/large", large)
        await filesystem.writeFileDurable("/work/small", "small", { mode: 0o600 })
        return (await filesystem.sync()).map(({ kind }) => kind)
      })
      return inOwn(options, async ({ runtime: { filesystem } }) => [
        (await digest(await filesystem.readFile("/work/large"))) === (await digest(large)),
        await filesystem.readText("/work/small"),
        (await filesystem.stat("/work/small"))?.mode,
        Array.from(new Set(kinds)),
        states,
      ])
    },
  },
  {
    name: "a durable write is on the disk before the page goes on",
    right: ["kept", 95],
    async got({ runtime }) {
      // Nothing is saved for a runtime without a disk.
      const refused = await errnoOf(runtime.filesystem.writeFile("/x", "x", { durable: true }))
      await runtime.dispose()
      const options = saved()
      await inOwn(options, ({ runtime: { filesystem } }) =>
        filesystem.writeFileDurable("/work/deep/er/file", "kept"),
      )
      return inOwn(options, async ({ runtime: { filesystem } }) => [
        await filesystem.readText("/work/deep/er/file"),
        refused,
      ])
    },
  },
  {
    name: "a program that writes at the same time loses nothing to a conditional write",
    right: 60,
    async got(place) {
      const { filesystem } = place.runtime
      await filesystem.writeFile("/work/log", "")
      const program = place.sh(
        "i=0; while [ $i -lt 30 ]; do echo program >> /work/log; i=$((i+1)); done",
      )
      for (let turn = 0; turn < 30;) {
        const old = await filesystem.readFile("/work/log")
        const next = new Blob([new Uint8Array(old!), encoder.encode("page\n")])
        const content = new Uint8Array(await next.arrayBuffer())
        const errno = await errnoOf(filesystem.writeFile("/work/log", content, { ifContent: old! }))
        if (errno === "none") turn++
      }
      await program
      return (await filesystem.readText("/work/log"))!.split("\n").length - 1
    },
  },
  {
    name: "a file that does not fit leaves the old one as it was",
    right: [28, true, "none"],
    isLarge: true,
    async got({ runtime: { filesystem } }) {
      const old = random(300 * KIB)
      await filesystem.writeFile("/work/file", old)
      const much = new Uint8Array(1024 * 1024 * KIB)
      const errno = await errnoOf(filesystem.writeFile("/work/file", much))
      const isSame = (await digest(await filesystem.readFile("/work/file"))) === (await digest(old))
      return [errno, isSame, await errnoOf(filesystem.writeFile("/work/other", old))]
    },
  },
  {
    name: "saved folders with thousands of names can be read, also while a file beside them is open",
    right: ["1900\n1900\n1901\n1900\n4200\n", ""],
    async got({ runtime }) {
      await runtime.dispose()
      return inOwn(saved(), async (own) => {
        const { out, err } = await own.sh(MANY_NAMES, { cwd: "/work" })
        return [out, err]
      })
    },
  },
  {
    name: "a program that goes through a large file sees what was changed just ahead of it, in memory",
    right: [ALL_RIGHT, ""],
    async got(place) {
      const { out, err } = await place.sh(CHANGED_AHEAD, { cwd: "/work" })
      return [out, err]
    },
  },
  {
    name: "a program that goes through a large file sees what was changed just ahead of it, on the disk",
    right: [ALL_RIGHT, ""],
    async got({ runtime }) {
      await runtime.dispose()
      return inOwn(saved(), async (own) => {
        const { out, err } = await own.sh(CHANGED_AHEAD, { cwd: "/work" })
        return [out, err]
      })
    },
  },
  {
    name: "nothing is left after the end, although calls still ran",
    right: { workers: 0, timers: 0, files: 0 },
    async got({ runtime }) {
      await runtime.dispose()
      const counting = count()
      try {
        return await inOwn(saved(), async (own) => {
          const { filesystem } = own.runtime
          await filesystem.ready()
          const before = own.counts().files
          const running = Array.from({ length: 8 }, (_, at) =>
            filesystem.writeFile(`/work/${at}`, new Uint8Array(700 * KIB)),
          )
          filesystem.sync().catch(() => {})
          await own.runtime.dispose()
          await Promise.all(running)
          return { ...(await settled(counting)), files: Math.max(0, own.counts().files - before) }
        })
      } finally {
        counting.stop()
      }
    },
  },
]
