/** Mounting a folder of the computer, and what is left of it when its programs end in the middle of something. */
import * as fs from "node:fs"
import { VfsErrnoError } from "../../../../../../vfs/errno.ts"
import { DASH, ENV, type PageCase, Place, sleep } from "../../case.ts"
import { errnoOf } from "../../files/cases.ts"
import { sh } from "../../life/in-page.ts"
import { endOf, Order, withBreakable } from "../../life/lost-cases.ts"
import { until } from "../../life/tools.ts"
import { inSecondThread } from "../cases.ts"
import { running } from "../running.ts"
import { asCase, folder, type FolderCase, type FolderOptions, HOST, hostMounts } from "./mounted.ts"
import { filesIn, INSIDE, inTree, nameOf, openIn, type Tree } from "./tree.ts"

const saysOf = (work: Promise<unknown>, { scratch }: Tree): Promise<string> =>
  work.then(
    () => "none",
    (error: unknown) => {
      const text = error instanceof VfsErrnoError ? error.message : String(error)
      return text.replaceAll(scratch, "")
    },
  )
const ROUNDS = 12
/** By then the programs run. */
const BEGUN_MS = 50
const STEP_MS = 7
const LARGE_BYTES = 1 << 24
/** How a program ends whose thread is gone. */
const KILLED = 137
/** Has a file open and computes. */
const HOLDS = "exec 3</host/a/b/file; while :; do :; done"
/** Each does nothing but calls of one kind. Two of them run at a time. */
const BUSY: Readonly<Record<string, string>> = {
  open: "while :; do for i in 1 2 3 4 5 6 7 8; do : < /host/a/b/file; done; done",
  read: "while :; do cat /host/large; done > /dev/null",
  list: "while :; do echo /host/*/*; done > /dev/null",
  start: "while :; do /host/script; done > /dev/null",
  write: "while :; do cat /host/large > /host/$$; done",
  append: "while :; do for i in 1 2 3 4 5 6 7 8; do echo $i >> /host/log; done; done",
  rename: "cd /host; mkdir $$; while :; do mv $$ $$.new; mv $$.new $$; done",
}

const MOUNTED: readonly FolderCase[] = [
  {
    name: "a folder is shown among the mounts, and stays as long as a program is in it",
    right: ["/host host true", 16, 16, "none", 0, 0],
    async got({ asks, place, tree }) {
      const { mounts } = place.runtime
      const { at, id, readOnly, type } = hostMounts(place)[0]!
      const said: unknown[] = [`${new TextDecoder().decode(at)} ${type} ${readOnly}`]
      // The program waits for the answer. Otherwise it could have left the folder before the page looks.
      const unmount = async (): Promise<void> => void said.push(await errnoOf(mounts.unmount(id)))
      await asks("open /host/a/file . wait close 4 chdir /host/a wait", [unmount, unmount])
      await unmount()
      return said.concat(openIn(tree).length, hostMounts(place).length)
    },
  },
  {
    name: "the page's own calls don't get into the folder yet",
    right: [95, 95, 95, 95, 95, 95],
    got: ({ place: { runtime } }) =>
      Promise.all(
        [
          runtime.filesystem.readFile(`${HOST}/file`),
          runtime.filesystem.writeFile(`${HOST}/new`, "x"),
          runtime.filesystem.mkdirp(`${HOST}/a/new`),
          runtime.filesystem.remove(`${HOST}/file`),
          runtime.mounts.mount({ at: `${HOST}/a`, type: "tmpfs" }),
          runtime.filesystem.root(`${HOST}/a`),
        ].map(errnoOf),
      ),
  },
  {
    name: "a runtime has one folder at a time, and gets the next one when that is gone",
    right: ["A runtime can have one folder of the computer at a time", "inside", "SECRET"],
    async got({ place, sh, tree }) {
      const { mounts } = place.runtime
      const other = { ...folder(tree), at: "/other", hostPath: tree.outside }
      const refused = await saysOf(mounts.mount(other), tree)
      const first = await sh("cat /host/file")
      await mounts.unmount(hostMounts(place)[0]!.id)
      await mounts.mount(other)
      return [refused, first, await sh("cat /other/file")]
    },
  },
  {
    name: "a runtime in another thread has the same folder, and closes only its own files",
    right: [
      [INSIDE, 0],
      ["open: 4", "wait: 1", `read: ${INSIDE}`, "open: 5", `read: ${INSIDE}`],
    ],
    async got({ asks, tree }) {
      let other: unknown
      const lines = await asks("open /host/a/file . wait read 9 open /host/file . read 9", [
        async () => void (other = await inSecondThread({ folder: tree.top })),
      ])
      return [other, lines]
    },
  },
]

/** What a script says in a runtime that has the folder from the start. */
async function beginWith(tree: Tree, script: string, options?: FolderOptions): Promise<string> {
  const own = new Place({ mounts: [{ at: "/", type: "tmpfs" }, folder(tree, options)] })
  try {
    return await own.sh(script).then(
      ({ out }) => out,
      () => "refused",
    )
  } finally {
    await own.runtime.dispose()
  }
}
const APART: readonly PageCase[] = [
  {
    name: "a runtime can begin with a folder, and doesn't without it when it isn't there",
    right: [INSIDE, "refused"],
    async got(place) {
      await place.runtime.dispose()
      return inTree(async (tree) => [
        await beginWith(tree, "cat /host/file"),
        await beginWith(tree, "true", { hostPath: tree.at("none") }),
      ])
    },
  },
  {
    name: "a folder that can't be mounted at its place is closed, and can be mounted at another one",
    right: [2, 0, INSIDE],
    got: (place) =>
      inTree(async (tree) => {
        const { mounts } = place.runtime
        const nowhere = folder(tree, { at: "/none/host", createMountPoint: false })
        const said: unknown[] = [await errnoOf(mounts.mount(nowhere)), openIn(tree).length]
        const { id } = await mounts.mount(folder(tree))
        said.push(await sh(place.runtime, "cat /host/file"))
        await mounts.unmount(id)
        return said
      }),
  },
  {
    name: "what is no folder of a disk is refused in words",
    right: [
      "No such file or directory: /top/none",
      "Not a directory: /top/file",
      "/proc is on a file system of the kind 0x9fa0, which programs may not use",
      "/sys is on a file system of the kind 0x62656572, which programs may not use",
      [],
    ],
    got: (place) =>
      inTree(async (tree) => {
        const orders: readonly FolderOptions[] = [
          { hostPath: tree.at("none") },
          { hostPath: tree.at("file") },
          { hostPath: "/proc" },
          { hostPath: "/sys" },
        ]
        const said: unknown[] = []
        for (const options of orders)
          said.push(await saysOf(place.runtime.mounts.mount(folder(tree, options)), tree))
        return said.concat([openIn(tree)])
      }),
  },
  {
    name: "when a thread ends by itself, the files that its program had open are closed, and the next program reads",
    right: [KILLED, true, INSIDE, 1, []],
    got: (place) =>
      inTree(async (tree) => {
        await place.runtime.dispose()
        return withBreakable(async (runtime, { failures, tell, runsIn }) => {
          const { id } = await runtime.mounts.mount(folder(tree))
          const isHeld = (): boolean => openIn(tree).includes(tree.at("a/b/file"))
          const { result } = runtime.spawn(DASH, ["-c", HOLDS], { env: ENV })
          await until(isHeld)
          tell(runsIn(0) > 0 ? 0 : 1, Order.Close)
          const said: unknown[] = [await endOf(result), await until(() => !isHeld())]
          said.push(await sh(runtime, "cat /host/file"), failures.length)
          await runtime.mounts.unmount(id)
          return said.concat([openIn(tree)])
        })
      }),
  },
]
/** The runtime says this when threads need longer to end than it waits for them. */
const LATE = "of the runtime still run"
/** A write on a busy computer can take many seconds. Only a thread that never ends takes as long as this. */
const LATE_MS = 60_000
/**
 * Waits for threads that are late, and answers what they leave open. The page never closes the folder itself while a thread is in it, so
 * its descriptor `top` can stay open when the runtime is over, see `Table.left`. Bun doesn't tell of threads, so there only their files show
 * when they have ended.
 */
async function leftByLateThreads(tree: Tree, top: number | undefined): Promise<readonly string[]> {
  const isTop = (file: number): boolean => file === top && nameOf(String(file)) === tree.top
  const isOver = await until(() => running.size === 0 && filesIn(tree).every(isTop), LATE_MS)
  // A thread that still runs may use any of them.
  if (!isOver) return [`threads or their files are left after ${LATE_MS} ms`].concat(openIn(tree))
  for (const file of filesIn(tree).filter(isTop)) fs.closeSync(file)
  return openIn(tree)
}
/** Ends a runtime in which this runs twice, after so long. Answers what is still open then, and what else went wrong. */
async function endAfter(ms: number, script: string, tree: Tree): Promise<readonly string[]> {
  const failures: string[] = []
  const own = new Place({ onError: (error) => void failures.push(String(error)) })
  const { runtime } = own
  await runtime.mounts.mount(folder(tree, { readOnly: false }))
  const [top] = filesIn(tree)
  const both = Promise.allSettled([own.sh(script), own.sh(script)])
  await sleep(ms)
  await runtime.dispose()
  await both
  const others = failures.filter((text) => !text.includes(LATE))
  const isLate = others.length < failures.length
  return others.concat(isLate ? await leftByLateThreads(tree, top) : openIn(tree))
}
/** Ends them at another moment each time, until one leaves something. */
async function leftOpen(place: Place, script: string, tree: Tree): Promise<readonly string[]> {
  fs.writeFileSync(tree.at("large"), new Uint8Array(LARGE_BYTES))
  fs.writeFileSync(tree.at("script"), "#!/bin/sh\n:\n", { mode: 0o755 })
  await place.runtime.dispose()
  for (let round = 0; round < ROUNDS; round++) {
    const left = await endAfter(BEGUN_MS + round * STEP_MS, script, tree)
    if (left.length > 0) return left
  }
  return []
}
const endings = Object.entries(BUSY).map(([what, script]): PageCase => ({
  name: `nothing stays open when a runtime ends while its programs ${what}`,
  right: [],
  got: (place) => inTree((tree) => leftOpen(place, script, tree)),
}))
export const mountedCases: readonly PageCase[] = MOUNTED.map(asCase).concat(APART, endings)
