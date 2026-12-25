/** Mounting a folder of the computer, and what is left of it when its programs end in the middle of something. */
import * as fs from "node:fs"
import { VfsErrnoError } from "../../../../../../vfs/errno.ts"
import { type PageCase, Place, sleep } from "../../case.ts"
import { errnoOf } from "../../files/cases.ts"
import { inSecondThread } from "../cases.ts"
import { asCase, folder, type FolderCase, type FolderOptions, HOST, hostMounts } from "./mounted.ts"
import { INSIDE, inTree, openIn, type Tree } from "./tree.ts"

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
/** Each does nothing but calls of one kind. */
const BUSY: Readonly<Record<string, string>> = {
  open: "while :; do for i in 1 2 3 4 5 6 7 8; do : < /host/a/b/file; done; done",
  read: "while :; do cat /host/large; done > /dev/null",
  list: "while :; do echo /host/*/*; done > /dev/null",
  start: "while :; do /host/script; done > /dev/null",
}

const MOUNTED: readonly FolderCase[] = [
  {
    name: "a folder is shown among the mounts, and stays as long as a program is in it",
    right: ["/host host true", 16, 16, "none", 0, 0],
    async got({ asks, place, tree }) {
      const { mounts } = place.runtime
      const { at, id, readOnly, type } = hostMounts(place)[0]!
      const said: unknown[] = [`${new TextDecoder().decode(at)} ${type} ${readOnly}`]
      const tries: Promise<unknown>[] = []
      const unmount = (): void => void tries.push(errnoOf(mounts.unmount(id)))
      await asks("open /host/a/file . wait close 4 chdir /host/a wait", [unmount, unmount])
      said.push(...(await Promise.all(tries)), await errnoOf(mounts.unmount(id)))
      return said.concat(openIn(tree).length, hostMounts(place).length)
    },
  },
  {
    name: "the page's own calls don't get into the folder yet",
    right: [95, 95, 95, 95],
    got: ({ place: { runtime } }) =>
      Promise.all(
        [
          runtime.filesystem.readFile(`${HOST}/file`),
          runtime.filesystem.writeFile(`${HOST}/new`, "x"),
          runtime.filesystem.mkdirp(`${HOST}/a/new`),
          runtime.filesystem.remove(`${HOST}/file`),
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

const APART: readonly PageCase[] = [
  {
    name: "what is no folder of a disk, or would be written, is refused in words",
    right: [
      "Programs can't write in a folder of the computer yet. Mount it with readOnly",
      "No such file or directory: /top/none",
      "Not a directory: /top/file",
      "/proc is on a file system of the kind 0x9fa0, which programs may not use",
      "/sys is on a file system of the kind 0x62656572, which programs may not use",
      [],
    ],
    got: (place) =>
      inTree(async (tree) => {
        const orders: readonly FolderOptions[] = [
          { readOnly: false },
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
]
/** Ends a runtime in which this runs twice, after so long. */
async function endAfter(ms: number, script: string, tree: Tree): Promise<void> {
  const own = new Place()
  const { runtime } = own
  await runtime.mounts.mount(folder(tree))
  const running = Promise.allSettled([own.sh(script), own.sh(script)])
  await sleep(ms)
  await runtime.dispose()
  await running
}
/** Ends them at another moment each time, and answers what is still open then. */
async function leftOpen(place: Place, script: string, tree: Tree): Promise<readonly string[]> {
  fs.writeFileSync(tree.at("large"), new Uint8Array(LARGE_BYTES))
  fs.writeFileSync(tree.at("script"), "#!/bin/sh\n:\n", { mode: 0o755 })
  await place.runtime.dispose()
  const left: string[] = []
  for (let round = 0; round < ROUNDS; round++) {
    await endAfter(BEGUN_MS + round * STEP_MS, script, tree)
    left.push(...openIn(tree))
  }
  return left
}
const endings = Object.entries(BUSY).map(([what, script]): PageCase => ({
  name: `nothing stays open when a runtime ends while its programs ${what}`,
  right: [],
  got: (place) => inTree((tree) => leftOpen(place, script, tree)),
}))
export const mountedCases: readonly PageCase[] = MOUNTED.map(asCase).concat(APART, endings)
