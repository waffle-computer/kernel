/**
 * Paths in a mounted folder, followed on the real files of this computer. What other processes would do in the middle of a walk is done
 * between two of its calls, so that it comes at the worst moment. `swap-cases.ts` lets them do it at any moment.
 */
import * as fs from "node:fs"
import { join } from "node:path"
import {
  EACCES,
  EINVAL,
  EIO,
  ELOOP,
  ENAMETOOLONG,
  ENOENT,
  ENOTDIR,
} from "../../../../../../kernel/abi/wire.ts"
import {
  type Computer,
  computer,
  type Seen,
} from "../../../../../../kernel/node/folder/computer.ts"
import { System } from "../../../../../../kernel/node/folder/systems.ts"
import { MOST_LINKS } from "../../../../../../kernel/node/folder/walk.ts"
import type { PageCase } from "../../case.ts"
import { type Answer, computerWith, inTree, lookedAt, openIn, type Tree, Walked } from "./tree.ts"

interface WalkCase {
  readonly name: string
  readonly right: readonly unknown[]
  readonly calls?: (tree: Tree) => Partial<Computer>
  readonly crossMounts?: boolean
  got(walked: Walked): readonly unknown[]
}
const toCase = ({ name, right, calls, crossMounts, got }: WalkCase): PageCase => ({
  name: `walk: ${name}`,
  right,
  got: () =>
    inTree((tree) => {
      const walked = new Walked(tree, computerWith(calls?.(tree) ?? {}), crossMounts)
      try {
        return got(walked)
      } finally {
        walked.close()
      }
    }),
})
const all = (walked: Walked, ...paths: readonly string[]): readonly Answer[] =>
  paths.map((path) => walked.to(path))
/** Whether nothing but its last name was missing, for each path. That becomes another error when a program wants to make a file there. */
const gaps = (walked: Walked, ...paths: readonly string[]): readonly boolean[] =>
  paths.map((path) => {
    const walk = walked.walk()
    try {
      walk.to(path, false)
      return walk.gap !== undefined
    } finally {
      walk.close()
    }
  })
/** Does something once, just before the `count`th call with this name. */
function before(name: string, count: number, work: () => void): (called: string) => void {
  let left = count
  return (called) => {
    if (called === name && --left === 0) work()
  }
}

/** A mount in the folder that is only pretended: nobody can make one without being root. What is in `names` is in it. */
const MOUNT = 1_000_000
const DEVICE = 1_000_000n
interface Pretended {
  readonly names: readonly string[]
  /** Its kind, or why the computer doesn't say it. */
  readonly system?: bigint | number
  /** The same for the number of the mount. */
  readonly mount?: number
  /** Without another device it is as if a directory of the same disk were mounted. */
  readonly hasDevice?: boolean
}
function mounted(
  tree: Tree,
  { names, system = System.EXT4, mount = MOUNT, hasDevice = true }: Pretended,
): Partial<Computer> {
  const inodes = new Set(names.map((name) => fs.lstatSync(tree.at(name), { bigint: true }).ino))
  const isThere = (file: number): boolean => {
    const seen = computer.look(file)
    return typeof seen !== "number" && inodes.has(seen.ino)
  }
  return {
    mountOf: (file) => (isThere(file) ? mount : computer.mountOf(file)),
    systemOf: (file) => (isThere(file) ? system : computer.systemOf(file)),
    look(file) {
      const seen = computer.look(file)
      if (typeof seen === "number" || !hasDevice || !isThere(file)) return seen
      return Object.assign(seen, { dev: DEVICE })
    },
  }
}
/** `sub` with a file, a directory with another one, and a link, and a single file. */
const HIDDEN = ["sub", "sub/file", "sub/deep", "sub/deep/file", "sub/link", "bound", "bound-link"]
function makeSub(tree: Tree): void {
  fs.mkdirSync(tree.at("sub/deep"), { recursive: true })
  for (const file of ["sub/file", "sub/deep/file", "bound"]) fs.writeFileSync(tree.at(file), "")
  tree.link("/found/in/sub", "sub/link")
  tree.link("/found/in/bound", "bound-link")
}
const pretends =
  (options: Omit<Pretended, "names"> = {}) =>
  (tree: Tree): Partial<Computer> => {
    makeSub(tree)
    return mounted(tree, { names: HIDDEN, ...options })
  }
const IN_SUB = [
  "sub",
  "sub/",
  "sub/.",
  "sub/..",
  "sub/file",
  "sub/none",
  "sub/deep/file",
  "sub/deep/none",
  "sub/deep/..",
  "sub/deep/../..",
  "sub/file/x",
  "sub/link",
  "sub/link/x",
  "bound",
  "bound/x",
  "bound-link",
]

/** What the computer answers for a file system that has no files for programs. */
const NO_STORAGE = {
  "/proc": System.PROC,
  "/sys": 0x62656572n,
  "a system that it can't name": -EIO,
}

const DEEP = 200
/** After so many names a walk lets go of the directories behind it. */
const AT_ONCE = 64
const WALKS: readonly WalkCase[] = [
  {
    name: "names, dots and slashes lead to what they name",
    right: ["/top", "/top/a/b", "/top/a/b", "/top/a/file", "/top/a", "/top/a/b", -ENOENT, -ENOENT],
    got: (walked) =>
      all(walked, "", "a/b", "./a//b/./", "a/b/../file", "a/b/..", "a/b/c/..", "none", "none/file"),
  },
  {
    name: "what isn't a directory has nothing below it, and no slash behind it",
    right: [-ENOTDIR, -ENOTDIR, -ENOTDIR, -ENOTDIR, "/top/file"],
    got: (walked) => all(walked, "file/", "file/x", "file/..", "file/.", "file"),
  },
  {
    name: "`..` in the folder itself leads to the program's own files",
    right: [{ out: "." }, { out: "./outside/file" }, { out: "./../outside" }, { out: "./x" }],
    got: (walked) =>
      all(walked, "..", "../outside/file", "a/../../../outside", "a/b/c/../../../../x"),
  },
  {
    name: "a link says a path of the program's system",
    right: [
      { out: "/outside" },
      { out: "/outside/file" },
      { out: "./outside/file" },
      "/top/a/b/file",
      "/top/a/file",
      "/top/absolute",
      { out: "/outside/" },
    ],
    got(walked) {
      const { tree } = walked
      tree.link("/outside", "absolute")
      tree.link("../../outside", "a/relative")
      tree.link("a/b", "inner")
      tree.link("../file", "a/b/up")
      const follow = { follow: false }
      return [
        ...all(walked, "absolute", "absolute/file", "a/relative/file", "inner/file", "inner/up"),
        walked.to("absolute", follow),
        walked.to("absolute/", follow),
      ]
    },
  },
  {
    name: "a link that leads out on the computer is never followed there",
    right: [{ out: "HERE" }, { out: "HERE/file" }, "/top/away", { out: "./outside/file" }],
    got(walked) {
      const { tree } = walked
      tree.link(tree.outside, "away")
      tree.link("../outside", "beside")
      const answers = [
        ...all(walked, "away", "away/file"),
        walked.to("away", { follow: false }),
        walked.to("beside/file"),
      ]
      return JSON.parse(JSON.stringify(answers).replaceAll(tree.outside, "HERE")) as unknown[]
    },
  },
  {
    name: `${MOST_LINKS} links are followed, one more is ELOOP`,
    right: ["/top/file", -ELOOP, -ELOOP, { out: "/x" }, 2],
    got(walked) {
      const { tree } = walked
      tree.link("file", "link1")
      for (let i = 2; i <= MOST_LINKS + 1; i++) tree.link(`link${i - 1}`, `link${i}`)
      tree.link("loop", "loop")
      tree.link("/x", "out1")
      tree.link("out1", "out2")
      const walk = walked.walk()
      const out = walk.to("out2", true)
      walk.close()
      return [...all(walked, `link${MOST_LINKS}`, `link${MOST_LINKS + 1}`, "loop"), out, walk.links]
    },
  },
  {
    name: "names that aren't UTF-8 are found byte by byte, and one that is too long is an error",
    right: [true, -ENOENT, -ENAMETOOLONG, -ENAMETOOLONG, -ENOENT],
    got(walked) {
      const name = "\xff\xfe"
      fs.writeFileSync(Buffer.from(walked.tree.at(name), "latin1"), "")
      return [
        typeof walked.to(name) === "string",
        ...all(walked, "\xff", "x".repeat(256), "x".repeat(4090), "a\0b"),
      ]
    },
  },
  {
    name: "a directory that the program may not search ends the walk, also for `.` and `..`",
    right: ["/top/a/b", -EACCES, -EACCES, -EACCES],
    got(walked) {
      const { ino } = fs.statSync(walked.tree.at("a/b"), { bigint: true })
      const maySearch = (directory: Seen): boolean => directory.ino !== ino
      return ["a/b", "a/b/file", "a/b/.", "a/b/.."].map((path) => walked.to(path, { maySearch }))
    },
  },
  {
    name: "a long path needs few descriptors, and `..` finds its way all the same",
    right: [true, "/top", { out: "." }, true],
    got(walked) {
      const { tree } = walked
      fs.mkdirSync(tree.at("d/".repeat(DEEP)), { recursive: true })
      let most = 0
      const note = (): number => (most = Math.max(most, openIn(tree).length))
      const calls = computerWith({ mountOf: (file) => note() && computer.mountOf(file) })
      const counted = new Walked(tree, calls)
      const down = "d/".repeat(DEEP)
      const up = "../".repeat(DEEP)
      const answers = [
        counted.to(down) === `/top/${down.slice(0, -1)}`,
        ...all(counted, down + up, `${down}${up}..`),
      ]
      counted.close()
      return [...answers, most < DEEP / 2]
    },
  },
  {
    name: "what a link says is read in its own directory, however long the path was",
    right: Array.from({ length: 5 }, () => "/found/below"),
    got: (walked) =>
      [1, AT_ONCE - 1, AT_ONCE, AT_ONCE + 1, DEEP].map((depth) => {
        const down = "d/".repeat(depth)
        fs.mkdirSync(walked.tree.at(down), { recursive: true })
        walked.tree.link("/found/below", `${down}link`)
        const walk = walked.walk()
        const end = walk.to(`${down}link`, false)
        const text = typeof end === "number" ? end : walked.calls.textOf(walk.over.file, walk.name)
        walk.close()
        return text
      }),
  },
  {
    name: "what can be opened but not looked at is an error, and is closed again",
    right: [-EIO, -EIO, "/top/a"],
    calls: (tree) => ({
      look: (file) => (pathOf(file) === tree.at("a/b") ? -EIO : computer.look(file)),
    }),
    got: (walked) => all(walked, "a/b", "a/b/file", "a"),
  },

  // What changes meanwhile

  {
    name: "a directory becomes a link that leads out before the next step",
    right: ["/top/a-old/b/file", { out: "/outside/b/file" }, true],
    calls(tree) {
      const swap = before("b", 1, () => {
        fs.renameSync(tree.at("a"), tree.at("a-old"))
        tree.link("/outside", "a")
      })
      return {
        open(directory, name) {
          swap(name)
          return computer.open(directory, name)
        },
      }
    },
    got: (walked) => [
      ...all(walked, "a/b/file", "a/b/file"),
      fs.lstatSync(walked.tree.at("a")).isSymbolicLink(),
    ],
  },
  {
    name: "a link becomes a directory or another link before its text is read",
    right: ["/top/x", { out: "/other" }],
    calls(tree) {
      tree.link("/outside", "x")
      let reads = 0
      return {
        textOf(directory, name) {
          fs.rmSync(tree.at("x"), { recursive: true })
          if (++reads === 1) fs.mkdirSync(tree.at("x"))
          else tree.link("/other", "x")
          return computer.textOf(directory, name)
        },
      }
    },
    got(walked) {
      const first = walked.to("x")
      fs.rmdirSync(walked.tree.at("x"))
      walked.tree.link("/outside", "x")
      return [first, walked.to("x")]
    },
  },
  {
    name: "a name that is a link each time somebody looks, but never when it is read, is ELOOP",
    right: [-ELOOP],
    calls(tree) {
      tree.link("/outside", "x")
      return { textOf: () => -EINVAL }
    },
    got: (walked) => all(walked, "x"),
  },
  {
    name: "the folder is renamed, and another one gets its name",
    right: ["/moved/a/file", { out: "./x" }],
    got(walked) {
      const { tree } = walked
      fs.renameSync(tree.top, join(tree.scratch, "moved"))
      fs.renameSync(tree.outside, tree.top)
      return all(walked, "a/file", "a/../../x")
    },
  },

  // From a directory that a program has open

  {
    name: "a held directory that was renamed in the folder goes on from its new place",
    right: [
      "/top/a/b/file",
      "/top/a/file",
      "/top/new/b/file",
      "/top/new",
      "/top/file",
      { out: "./file" },
    ],
    got(walked) {
      const { tree } = walked
      const start = walked.held("a/b")
      const to = (path: string): Answer => walked.to(path, { start })
      const first = [to("file"), to("../file")]
      fs.mkdirSync(tree.at("new"))
      fs.renameSync(tree.at("a/b"), tree.at("new/b"))
      const answers = first.concat(["file", "..", "../../file", "../../../file"].map(to))
      walked.calls.close(start.file)
      return answers
    },
  },
  {
    name: "a held directory that was moved out of the folder can be used, but has nothing above it",
    right: ["/moved/file", "/moved/c", "/moved", -ENOENT, -ENOENT, -ENOENT],
    got(walked) {
      const { tree } = walked
      const start = walked.held("a/b")
      fs.renameSync(tree.at("a/b"), join(tree.scratch, "moved"))
      const answers = ["file", "c", "c/..", "..", "../file", "c/../../outside/file"].map((path) =>
        walked.to(path, { start }),
      )
      walked.calls.close(start.file)
      return answers
    },
  },
  {
    name: "a held directory that was deleted still leads up, and has no names",
    right: ["/top/a/b", -ENOENT, "/top/a/b/c (deleted)"],
    got(walked) {
      const start = walked.held("a/b/c")
      fs.rmSync(walked.tree.at("a/b/c"), { recursive: true })
      const answers = ["..", "file", "."].map((path) => walked.to(path, { start }))
      walked.calls.close(start.file)
      return answers
    },
  },
  {
    // The held one is in `nest`, which has never been in the folder. Only what was around it gets there, once it has left.
    name: "a directory comes into the folder while somebody climbs through it, but not the one that it began at",
    right: [-ENOENT, 1],
    got(walked) {
      const { tree } = walked
      const nest = join(tree.scratch, "crate/nest")
      fs.mkdirSync(nest, { recursive: true })
      const start = walked.held("a/b")
      fs.renameSync(tree.at("a/b"), join(nest, "b"))
      let swaps = 0
      let isUp = 0
      const calls = computerWith({
        openAbove(directory) {
          // `nest`, then `crate`. Before anybody asks what is above that:
          if (++isUp === 3) {
            swaps++
            fs.renameSync(nest, join(tree.scratch, "nest"))
            fs.renameSync(join(tree.scratch, "crate"), tree.at("crate"))
          }
          return computer.openAbove(directory)
        },
      })
      const other = new Walked(tree, calls)
      const answers = [other.to("..", { start }), swaps]
      other.close()
      walked.calls.close(start.file)
      return answers
    },
  },
  {
    // Twice the held one seems to be in the folder, each time by another way.
    name: "two directories come into the folder one after the other while somebody climbs through them",
    right: [-ENOENT, 3],
    got(walked) {
      const { tree } = walked
      const [crate, box, nest] = ["crate", "box", "nest"].map((name) => join(tree.scratch, name))
      fs.mkdirSync(join(crate!, "nest"), { recursive: true })
      fs.mkdirSync(box!)
      const start = walked.held("a/b")
      fs.renameSync(tree.at("a/b"), join(crate!, "nest/b"))
      const moves = new Map([
        [3, () => comeIn(crate!, "crate")],
        [4, () => fs.renameSync(nest!, join(box!, "nest"))],
        [5, () => comeIn(box!, "box")],
      ])
      const comeIn = (around: string, name: string): void => {
        fs.renameSync(join(around, "nest"), nest!)
        fs.renameSync(around, tree.at(name))
      }
      let asked = 0
      let made = 0
      const calls = computerWith({
        openAbove(directory) {
          const move = moves.get(++asked)
          if (move) made++
          move?.()
          return computer.openAbove(directory)
        },
      })
      const other = new Walked(tree, calls)
      const answers = [other.to("..", { start }), made]
      other.close()
      walked.calls.close(start.file)
      return answers
    },
  },
  {
    name: "directories that are moved in the folder while somebody climbs are no error",
    right: ["/top/other/b"],
    calls(tree) {
      fs.mkdirSync(tree.at("other"))
      let climbs = 0
      return {
        openAbove(directory) {
          // To `a/b`, and from there twice up to the folder. The second time is another way.
          if (++climbs === 4) fs.renameSync(tree.at("a/b"), tree.at("other/b"))
          return computer.openAbove(directory)
        },
      }
    },
    got(walked) {
      const start = walked.held("a/b/c")
      const answer = walked.to("..", { start })
      walked.calls.close(start.file)
      return [answer]
    },
  },

  // Other mounts in the folder

  ...[true, false].map((hasDevice): WalkCase => ({
    name: `another mount in the folder is an empty directory, ${hasDevice ? "also when it is of another disk" : "also when it is of the same disk"}`,
    right: [
      "/top/sub (shut)",
      "/top/sub (shut)",
      "/top/sub (shut)",
      "/top",
      ...Array.from({ length: 9 }, () => -ENOENT),
      -EACCES,
      -ENOTDIR,
      -EACCES,
    ],
    calls: pretends({ hasDevice }),
    got: (walked) => all(walked, ...IN_SUB),
  })),
  {
    name: "another mount can begin where a long path lets go of its directories",
    right: [AT_ONCE - 1, AT_ONCE, AT_ONCE + 1].flatMap((depth) => [
      `/top${"/d".repeat(depth - 1)}`,
      `/top${"/d".repeat(depth - 1)}/sub (shut)`,
      -ENOENT,
    ]),
    got: (walked) =>
      [AT_ONCE - 1, AT_ONCE, AT_ONCE + 1].flatMap((depth) => {
        const { tree } = walked
        const sub = `${"d/".repeat(depth - 1)}sub`
        fs.mkdirSync(tree.at(sub), { recursive: true })
        fs.writeFileSync(tree.at(`${sub}/file`), "")
        const own = new Walked(tree, computerWith(mounted(tree, { names: [sub, `${sub}/file`] })))
        const answers = all(own, `${sub}/..`, `${sub}/.`, `${sub}/file`)
        own.close()
        return answers
      }),
  },
  {
    name: "nobody gets where the computer doesn't say which mount it is",
    right: [-EIO, -EIO, -EIO, "/top/a/file"],
    calls: pretends({ mount: -EIO }),
    got: (walked) => all(walked, "sub", "sub/file", "bound", "a/file"),
  },
  {
    name: "an error of another mount is as if nothing were there",
    right: [-ENOENT, -ENOENT, -ENOENT, -ENAMETOOLONG],
    calls: pretends(),
    got: (walked) => [
      walked.to("sub/deep/file", { maySearch: ({ ino }) => ino !== inodeOf(walked, "sub/deep") }),
      ...all(walked, `sub/${"x".repeat(256)}`, `sub/deep/${"x".repeat(256)}`, "x".repeat(256)),
    ],
  },
  {
    name: "only the last name can be missing, and of another mount not even that is told",
    right: [true, true, true, false, false, true].concat(Array<boolean>(7).fill(false)),
    calls: pretends(),
    got: (walked) =>
      gaps(
        walked,
        "none",
        "a/none",
        "a/none//",
        "none/x",
        "none/.",
        "sub/../none",
        "sub/none",
        "sub/none/x",
        "sub/deep/none",
        "sub/deep/none/",
        "sub/deep/none/x",
        "sub/deep/../none",
        "sub/file/none",
      ),
  },
  {
    name: "with crossMounts the last name can be missing on another disk too",
    right: [true, true, false],
    crossMounts: true,
    calls: pretends(),
    got: (walked) => gaps(walked, "sub/none", "sub/deep/none", "sub/none/x"),
  },
  {
    name: "with crossMounts other disks are part of the folder",
    right: [
      "/top/sub",
      "/top",
      "/top/sub/file",
      -ENOENT,
      "/top/sub/deep/file",
      { out: "/found/in/sub" },
      "/top/bound",
      "/top/sub",
    ],
    crossMounts: true,
    calls: pretends(),
    got(walked) {
      const start = walked.held("sub/deep")
      const answers = [
        ...all(
          walked,
          "sub",
          "sub/deep/../..",
          "sub/file",
          "sub/none",
          "sub/deep/file",
          "sub/link",
          "bound",
        ),
        walked.to("..", { start }),
      ]
      walked.calls.close(start.file)
      return answers
    },
  },
  ...Object.entries(NO_STORAGE).map(([what, system]): WalkCase => ({
    name: `also with crossMounts nobody gets into ${what}`,
    right: ["/top/sub (shut)", -ENOENT, -ENOENT, -EACCES, -EACCES],
    crossMounts: true,
    calls: pretends({ system }),
    got: (walked) => all(walked, "sub", "sub/file", "sub/deep/../..", "bound", "bound-link"),
  })),
  {
    name: "the folder mounted once more in itself is not its top",
    right: ["/top/a", "/top/a/b", { out: "." }],
    crossMounts: true,
    calls(tree) {
      // `a/b` looks like the folder, and has another mount.
      const top = fs.statSync(tree.top, { bigint: true })
      const isInner = (file: number): boolean => pathOf(file) === tree.at("a/b")
      return {
        mountOf: (file) => (isInner(file) ? MOUNT : computer.mountOf(file)),
        look: (file) => (isInner(file) ? top : computer.look(file)),
      }
    },
    got(walked) {
      const start = walked.held("a/b")
      const inner = walked.held("a/b/c")
      const answers = [
        walked.to("..", { start }),
        walked.to("..", { start: inner }),
        walked.to("../../../..", { start: inner }),
      ]
      for (const { file } of [start, inner]) walked.calls.close(file)
      return answers
    },
  },
  {
    name: "a directory mounted once more in itself is not the root of the computer",
    right: ["/top/a/b/c", "/top/a/b"],
    crossMounts: true,
    calls(tree) {
      fs.mkdirSync(tree.at("a/b/c/d"))
      // Above `c` there is `b`, which looks the same. Only at the root that is the end.
      const outer = fs.statSync(tree.at("a/b"), { bigint: true })
      const isInner = (file: number): boolean => pathOf(file) === tree.at("a/b/c")
      return {
        mountOf: (file) => (isInner(file) ? MOUNT : computer.mountOf(file)),
        look: (file) => (isInner(file) ? outer : computer.look(file)),
      }
    },
    got(walked) {
      const start = walked.held("a/b/c/d")
      const answers = ["..", "../.."].map((path) => walked.to(path, { start }))
      walked.calls.close(start.file)
      return answers
    },
  },
]
/** Where a file that is open lies now. */
const pathOf = (file: number): string => fs.readlinkSync(`/proc/self/fd/${file}`)
const inodeOf = ({ calls, tree }: Walked, path: string): bigint => {
  const file = calls.openTop(tree.at(path))
  const { ino } = lookedAt(calls, file)
  calls.close(file)
  return ino
}
export const walkCases: readonly PageCase[] = WALKS.map(toCase)
