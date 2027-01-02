/** What programs change in a folder of the computer, through the calls of a C library, and what the computer then has there. */
import * as fs from "node:fs"
import type { PageCase } from "../../case.ts"
import { asCase, type FolderCase, type FolderOptions, HOST, type Mounted } from "./mounted.ts"
import { INSIDE, SECRET, type Tree } from "./tree.ts"

const NOT_THERE = "No such file or directory"
const EXISTS = "File exists"
const NOT_A_DIRECTORY = "Not a directory"
const A_DIRECTORY = "Is a directory"
const NOT_PERMITTED = "Operation not permitted"
const NOT_EMPTY = "Directory not empty"
const INVALID = "Invalid argument"
const OTHER_DISK = "Cross-device link"
const IN_USE = "Resource busy"
const DENIED = "Permission denied"
const TAKEN = "Resource temporarily unavailable"
const NOT_OPEN = "Bad file descriptor"
const NO_WAY = "Not supported"
const TOO_LARGE = "File too large"

const WRITABLE: FolderOptions = { readOnly: false }

const textAt = (tree: Tree, path: string): string => fs.readFileSync(tree.at(path), "utf8")
const modeOf = (tree: Tree, path: string): string =>
  (fs.statSync(tree.at(path)).mode & 0o7777).toString(8)
/** All that is in a directory of the folder, with what files contain and links say. */
function shapeOf(tree: Tree, directory = ""): readonly string[] {
  const names = fs.readdirSync(tree.at(directory)).toSorted()
  return names.flatMap((name) => {
    const path = directory + name
    const seen = fs.lstatSync(tree.at(path))
    if (seen.isDirectory()) return [`${path}/`].concat(shapeOf(tree, `${path}/`))
    if (seen.isSymbolicLink()) return [`${path} -> ${fs.readlinkSync(tree.at(path))}`]
    return [`${path}: ${textAt(tree, path)}`]
  })
}
/** What is beside the folder is as it was. */
const isOutsideSame = ({ outside, scratch }: Tree): boolean =>
  [outside, `${outside}/a`, `${outside}/a/b`, scratch].every(
    (place) => fs.readFileSync(`${place}/file`, "utf8") === SECRET,
  ) && fs.readdirSync(outside).length === 2

/** The same files as in a new tree, in the kernel's own store. */
const OWN = "/work/own"
const MAKE_OWN = `mkdir -p ${OWN}/a/b/c; for d in . a a/b a/b/c; do printf ${INSIDE} > ${OWN}/$d/file; done`
/** Calls with the paths of the folder as `/at`, each beside its answer. */
type Script = readonly (readonly [call: string, answer: string])[]
/** Programs can't tell which of the two folders they are in. The answers are Linux's. */
async function inBoth({ asks, sh, tree }: Mounted, script: Script): Promise<unknown> {
  const calls = script.map(([call]) => call).join(" ")
  const inFolder = await asks(calls.replaceAll("/at", HOST))
  await sh(MAKE_OWN)
  const inStore = await asks(calls.replaceAll("/at", OWN))
  const isSame = inStore.every((line, i) => line === inFolder[i])
  return [isSame ? inFolder : { inFolder, inStore }, shapeOf(tree)]
}
/** `shape` is what the folder has in it after that. */
const sameInBoth = (name: string, script: Script, shape: readonly string[]): FolderCase => ({
  name,
  right: [script.map(([call, answer]) => `${call.split(" ")[0]}: ${answer}`), shape],
  options: WRITABLE,
  got: (mounted) => inBoth(mounted, script),
})

const WRITES: Script = [
  ["open /at/new wc", "4"],
  ["write abc", "3"],
  ["pwrite X 1", "1"],
  // Not behind what was written at a place.
  ["write d", "1"],
  ["read 1", NOT_OPEN],
  ["open /at/new .", "5"],
  ["read 9", "aXcd"],
  ["write x", NOT_OPEN],
  ["open /at/new ba", "6"],
  ["write e", "1"],
  ["seek 0 c", "5"],
  // At the end after all, and that doesn't move the position.
  ["pwrite f 0", "1"],
  ["seek 0 c", "5"],
  ["pread 9 0", "aXcdef"],
  ["pwrite x -1", INVALID],
  ["size 3", "3"],
  ["ftruncate", "0"],
  ["pread 9 0", "aXc"],
  ["size 7", "7"],
  ["truncate /at/new", "0"],
  ["seek 0 e", "7"],
  ["fsync", "0"],
  ["size -1", "-1"],
  ["ftruncate", INVALID],
  ["rawsize", INVALID],
  ["seek 0 e", "7"],
  ["truncate /at/new", INVALID],
  ["size 3", "3"],
  ["truncate /at/a", A_DIRECTORY],
  ["truncate /at/none", NOT_THERE],
  ["open /at/new bt", "7"],
  ["read 9", "0"],
  // Leaves a gap.
  ["seek 2 s", "2"],
  ["write g", "1"],
  ["seek 0 s", "0"],
  ["write 01", "2"],
  // Nobody has to read or write a file to empty it.
  ["open /at/a/file t", "8"],
  ["seek 0 e", "0"],
]
/** 2^53, the first place that not every number in the kernel can say. What `size` prints of it are its lower 32 bits. */
const FAR = "9007199254740992"
const FAR_AWAY: Script = [
  ["open /at/file b", "4"],
  [`pwrite X ${FAR}`, TOO_LARGE],
  [`pread 9 ${FAR}`, "0"],
  [`size ${FAR}`, "0"],
  ["ftruncate", TOO_LARGE],
  ["truncate /at/file", TOO_LARGE],
  ["write I", "1"],
  ["pread 9 0", "Inside"],
]
const APPENDS: Script = [
  ["open /at/file b", "4"],
  ["append a", "0"],
  ["flags", "ba"],
  ["write X", "1"],
  ["seek 0 s", "0"],
  ["write Y", "1"],
  ["append .", "0"],
  ["flags", "b"],
  ["seek 0 s", "0"],
  ["write Z", "1"],
  ["pread 9 0", "ZnsideXY"],
  ["append a", "0"],
  ["write W", "1"],
  // Whatever the place.
  ["pwrite U 0", "1"],
  ["seek 0 c", "9"],
  ["append .", "0"],
  ["pwrite V 1", "1"],
  ["pread 12 0", "ZVsideXYWU"],
  ["open /at/file .", "5"],
  ["append a", "0"],
  ["flags", "ra"],
  ["write x", NOT_OPEN],
]
const NEW_NAMES: Script = [
  ["mkdir /at/new", "0"],
  ["mkdir /at/new", EXISTS],
  ["mkdir /at/new/", EXISTS],
  ["mkdir /at/slash/", "0"],
  ["mkdir /at/file", EXISTS],
  ["mkdir /at/file/x", NOT_A_DIRECTORY],
  ["mkdir /at/none/x", NOT_THERE],
  ["mkdir /at/.", EXISTS],
  ["mkdir /at/a/..", EXISTS],
  ["symlink file /at/link", "0"],
  ["symlink none /at/dangling", "0"],
  ["symlink x /at/file", EXISTS],
  ["symlink x /at/dangling", EXISTS],
  ["symlink x /at/x/", NOT_THERE],
  ["mkdir /at/dangling", EXISTS],
  ["link /at/file /at/hard", "0"],
  ["same /at/file /at/hard", "same, same disk"],
  ["link /at/link /at/other", "0"],
  ["readlink /at/other", "file"],
  ["link /at/a /at/x", NOT_PERMITTED],
  ["link /at/none /at/x", NOT_THERE],
  ["link /at/file /at/a", EXISTS],
  ["link /at/file /at/hard", EXISTS],
  ["link /at/file/ /at/x", NOT_A_DIRECTORY],
  ["link /at/file /at/x/", NOT_THERE],
  ["open /at/a/ wc", A_DIRECTORY],
  ["open /at/x/ wc", A_DIRECTORY],
  ["open /at/a/. wc", A_DIRECTORY],
  ["open /at/a/.. wc", A_DIRECTORY],
  ["open /at/file/x wc", NOT_A_DIRECTORY],
  ["open /at/none/x wc", NOT_THERE],
  ["open /at/hard wcx", EXISTS],
  ["open /at/dangling wcx", EXISTS],
  ["lstat /at/none", NOT_THERE],
  ["open /at/dangling wc", "4"],
  ["write through", "7"],
  ["open /at/none .", "5"],
  ["read 9", "through"],
  ["open /at/x wcxq", "6"],
  ["flags", "wq"],
]
const NAMES_THAT_GO: Script = [
  ["mkdir /at/new", "0"],
  ["symlink a /at/link", "0"],
  ["rmdir /at/file", NOT_A_DIRECTORY],
  ["rmdir /at/link", NOT_A_DIRECTORY],
  ["rmdir /at/a", NOT_EMPTY],
  ["rmdir /at/none", NOT_THERE],
  ["rmdir /at/a/.", INVALID],
  ["rmdir /at/a/..", NOT_EMPTY],
  ["unlink /at/a", A_DIRECTORY],
  ["unlink /at/a/", A_DIRECTORY],
  ["unlink /at/a/.", A_DIRECTORY],
  ["unlink /at/none", NOT_THERE],
  ["unlink /at/link", "0"],
  ["rmdir /at/new/", "0"],
  ["lstat /at/new", NOT_THERE],
  ["open /at/file b", "4"],
  ["unlink /at/file", "0"],
  ["write more", "4"],
  ["pread 9 0", "morede"],
  ["lstat /at/file", NOT_THERE],
  ["unlink /at/file", NOT_THERE],
]
const NAMES_THAT_MOVE: Script = [
  ["rename /at/file /at/moved", "0"],
  ["lstat /at/file", NOT_THERE],
  ["rename /at/moved /at/a/file", "0"],
  ["rename /at/none /at/x", NOT_THERE],
  ["rename /at/a /at/a/b/x", INVALID],
  ["rename /at/a/b /at/a", NOT_EMPTY],
  ["rename /at/a/b /at/a/file", NOT_A_DIRECTORY],
  ["rename /at/a/file /at/a/b", A_DIRECTORY],
  ["rename /at/a/. /at/x", IN_USE],
  ["rename /at/a /at/a/..", IN_USE],
  ["mkdir /at/new", "0"],
  ["rename /at/a/b /at/new", "0"],
  ["rename /at/new/ /at/again/", "0"],
  ["link /at/a/file /at/hard", "0"],
  ["rename /at/a/file /at/hard", "0"],
  ["same /at/a/file /at/hard", "same, same disk"],
  ["symlink a /at/link", "0"],
  ["rename /at/hard /at/link", "0"],
  ["readlink /at/link", INVALID],
  ["access /at/again/c/file r", "0"],
]
const FLOCKS: Script = [
  ["link /at/file /at/hard", "0"],
  ["open /at/file .", "4"],
  ["flock x", "0"],
  ["open /at/hard .", "5"],
  ["flock x", TAKEN],
  ["flock s", TAKEN],
  ["use 4", "4"],
  ["flock s", "0"],
  ["use 5", "5"],
  ["flock s", "0"],
  ["use 4", "4"],
  ["flock u", "0"],
  ["use 5", "5"],
  ["flock x", "0"],
  ["open /at/a/file .", "6"],
  ["flock x", "0"],
  ["close 5", "0"],
  ["use 4", "4"],
  ["flock x", "0"],
]
/** Ranges are for a process. `fork` lets a child do the rest first, whose locks go when it ends. */
const LOCKS = {
  before: [
    ["link /at/file /at/hard", "0"],
    ["open /at/file b", "4"],
    ["lock w s 1 2", "0"],
    ["seek 4 s", "4"],
    ["lock r c 0 1", "0"],
    ["lock w e -1 1", "0"],
    ["lock w s -1 1", INVALID],
  ],
  child: [
    ["fork", "child"],
    ["open /at/hard b", "5"],
    ["lock w s 2 1", TAKEN],
    ["lock r s 4 1", "0"],
    ["lock w s 3 1", "0"],
    ["locked w s 0 0", "write 1 2"],
    ["locked w s 4 1", "read 4 1"],
    ["locked r e 0 -1", "write 5 1"],
  ],
  parent: [
    ["fork", "parent"],
    ["open /at/hard b", "5"],
    ["lock w s 2 1", "0"],
    ["lock r s 4 1", "0"],
    ["lock w s 3 1", "0"],
    ["locked w s 0 0", "free"],
    ["locked w s 4 1", "free"],
    ["locked r e 0 -1", "free"],
  ],
} as const satisfies Readonly<Record<string, Script>>
/** When a process closes any descriptor of a file, all its ranges of that file go. */
const LOST_LOCKS = {
  before: [
    ["link /at/file /at/hard", "0"],
    ["open /at/file b", "4"],
    ["lock w s 1 2", "0"],
    ["open /at/a/file b", "5"],
    ["lock w s 1 2", "0"],
    ["open /at/hard .", "6"],
    ["close 6", "0"],
  ],
  child: [
    ["fork", "child"],
    ["use 5", "5"],
    ["locked w s 1 1", "write 1 2"],
    ["use 4", "4"],
    ["locked w s 1 1", "free"],
  ],
  parent: [
    ["fork", "parent"],
    ["use 5", "5"],
    ["locked w s 1 1", "free"],
    ["use 4", "4"],
    ["locked w s 1 1", "free"],
  ],
} as const satisfies Readonly<Record<string, Script>>
const forked = (
  name: string,
  { before, child, parent }: Readonly<Record<"before" | "child" | "parent", Script>>,
  shape: readonly string[],
): FolderCase => {
  const calls = before.concat(child)
  const { right } = sameInBoth(name, calls.concat(parent), shape)
  return { name, right, options: WRITABLE, got: (mounted) => inBoth(mounted, calls) }
}

const INNER = ["a/", "a/b/", "a/b/c/", "a/b/c/file: inside", "a/b/file: inside", "a/file: inside"]
/** Longer than what goes to the computer in one piece. */
const LARGE_BYTES = 5_000_001
const WRITERS = 4
const LINES = 500
/** Several processes write lines at the same time, each to where `to` says. */
const writers = (to: string): string =>
  `for w in 1 2 3 ${WRITERS}; do (i=0; while [ $i -lt ${LINES} ]; do echo line-$w-$i; i=$((i+1)); done ${to}) & done; wait`
const countOf = (text: string): number =>
  new Set(text.split("\n").filter((line) => /^line-\d-\d+$/.test(line))).size
const MICROSECOND = 1000n
const isNear = (one: bigint, other: bigint): boolean =>
  one - other <= MICROSECOND && other - one <= MICROSECOND
const seenAt = (tree: Tree, path: string): fs.BigIntStats =>
  fs.lstatSync(tree.at(path), { bigint: true })
const isAnswer = (line: string): boolean => !/^(mode|umask|size)/.test(line)

const CASES: readonly FolderCase[] = [
  sameInBoth("what programs write is in the computer's file, and all programs read it", WRITES, [
    "a/",
    "a/b/",
    "a/b/c/",
    "a/b/c/file: inside",
    "a/b/file: inside",
    "a/file: ",
    "file: inside",
    "new: 01g",
  ]),
  sameInBoth(
    "a place that is too far away for any file leaves the file as it is",
    FAR_AWAY,
    INNER.concat(["file: Inside"]),
  ),
  sameInBoth(
    "a program can change whether a file that is open is written at its end",
    APPENDS,
    INNER.concat(["file: ZVsideXYWU"]),
  ),
  sameInBoth(
    "new files, directories and links are the computer's",
    NEW_NAMES,
    INNER.concat([
      "dangling -> none",
      "file: inside",
      "hard: inside",
      "link -> file",
      "new/",
      "none: through",
      "other -> file",
      "slash/",
      "x: ",
    ]),
  ),
  sameInBoth(
    "a file that a program removes is gone, but whoever has it open goes on",
    NAMES_THAT_GO,
    INNER,
  ),
  sameInBoth(
    "a file or directory gets another name, also in the place of another",
    NAMES_THAT_MOVE,
    [
      "a/",
      "a/file: inside",
      "again/",
      "again/c/",
      "again/c/file: inside",
      "again/file: inside",
      "link: inside",
    ],
  ),
  sameInBoth(
    "`flock` is for all names of a file, until its open file is closed",
    FLOCKS,
    INNER.concat(["file: inside", "hard: inside"]),
  ),
  forked(
    "a process locks parts of a file against others",
    LOCKS,
    INNER.concat(["file: inside", "hard: inside"]),
  ),
  forked(
    "a process that closes a file has no locks of it any more",
    LOST_LOCKS,
    INNER.concat(["file: inside", "hard: inside"]),
  ),
  {
    name: "a large file is written whole, by tools and through a shared position",
    right: ["", true, WRITERS * LINES, WRITERS * LINES],
    options: WRITABLE,
    prepare(tree) {
      const bytes = Uint8Array.from({ length: LARGE_BYTES }, (_, i) => (i * 31) >> 5)
      fs.writeFileSync(tree.at("large"), bytes)
    },
    async got({ sh, tree }) {
      const said = await sh(
        `cp /host/large /host/a/copy; exec 8> /host/shared; ${writers(">&8")}; ${writers(">> /host/log")}`,
      )
      const isWhole = fs.readFileSync(tree.at("large")).equals(fs.readFileSync(tree.at("a/copy")))
      return [said, isWhole, countOf(textAt(tree, "shared")), countOf(textAt(tree, "log"))]
    },
  },
  {
    name: "a name in the folder and one outside of it are on two disks",
    right: [
      ["open: 4", "write: 3"].concat(
        ["rename", "link", "rename", "link", "rename"].map((call) => `${call}: ${OTHER_DISK}`),
      ),
      "inside",
      ["file: inside", "own: own"],
      true,
    ],
    options: WRITABLE,
    prepare: (tree) => tree.link("../work", "up"),
    async got({ asks, sh, tree }) {
      const said = await asks(
        "open /work/own wc write own rename /work/own /host/x link /work/own /host/x rename /host/file /work/x link /host/file /work/x rename /host/file /host/up/x",
      )
      const moved = await sh("mv /work/own /host/own; mv /host/a /work/a; cat /work/a/b/c/file")
      fs.unlinkSync(tree.at("up"))
      return [said, moved, shapeOf(tree), isOutsideSame(tree)]
    },
  },
  {
    name: "a path through a link out of the folder changes the program's own files, never the computer's",
    right: [
      ["mkdir: 0", "open: 4", "write: 3", "rename: 0", "link: 0", "unlink: 0", "chmod: 0"].concat(
        "open: 5",
        "write: 3",
        Array.from(
          ["open", "open", "mkdir", "unlink", "rename", "truncate"],
          (call) => `${call}: ${NOT_THERE}`,
        ),
        `chmod: ${NOT_THERE}`,
        `times: ${NOT_THERE}`,
      ),
      "own\ntwo\n",
      true,
      INNER.concat(
        "beside -> /outside/file",
        "file: inside",
        "out -> /work/out",
        "secret -> /outside",
        "up -> ../work",
      ),
    ],
    options: WRITABLE,
    prepare(tree) {
      tree.link("../work", "up")
      tree.link("/work/out", "out")
      tree.link(`${tree.outside}/file`, "beside")
      tree.link(tree.outside, "secret")
    },
    async got({ asks, sh, tree }) {
      const said = await asks(
        "mkdir /host/up/new open /host/up/new/file wc write own rename /host/up/new/file /host/up/new/moved link /host/up/new/moved /host/up/hard unlink /host/up/new/moved chmod /host/up/hard open /host/out wc write two open /host/beside w open /host/beside wc mkdir /host/secret/x unlink /host/secret/file rename /host/file /host/secret/file truncate /host/beside chmod /host/beside times /host/beside",
      )
      const own = await sh("cat /work/hard; echo; cat /work/out; echo")
      const shape = shapeOf(tree).map((line) => line.replace(tree.scratch, ""))
      return [said, own, isOutsideSame(tree), shape]
    },
  },
  {
    name: "a path through a program's own link changes the folder",
    right: [
      [
        "symlink: 0",
        "mkdir: 0",
        "open: 4",
        "write: 3",
        "rename: 0",
        "rename: 0",
        "chdir: 0",
      ].concat("mkdir: 0", "rename: 0"),
      INNER.concat("back/", "file: new", "last/"),
    ],
    options: WRITABLE,
    async got({ asks, tree }) {
      const said = await asks(
        "symlink /host /work/in mkdir /work/in/dir open /work/in/a/new wc write new rename /work/in/a/new /host/file rename /host/dir /work/in/a/dir chdir /work/in/a mkdir ../last rename dir ../back",
      )
      return [said, shapeOf(tree)]
    },
  },
  {
    name: "a new file has the mode that its program wants, and nobody gets the owner's rights on the computer",
    right: [
      [
        "open: 4",
        "mkdir: 0",
        "open: 5",
        "mkdir: 0",
        "open: 6",
        "chmod: 0",
        "chmod: 0",
        "mkdir: 0",
      ].concat("open: 7", "fchmod: 0", `lchmod: ${NO_WAY}`),
      [
        "new 666",
        "all 1777",
        "run 750",
        "some 750",
        "bits 755",
        "file 755",
        "a 2775",
        "a/own 2775",
      ].concat("last 1640"),
    ],
    options: WRITABLE,
    prepare: (tree) => tree.link("file", "link"),
    async got({ asks, tree }) {
      const said = await asks(
        "umask 0 mode 666 open /host/new wc mode 1777 mkdir /host/all umask 27 mode 777 open /host/run wc mkdir /host/some umask 0 mode 4755 open /host/bits wc mode 6755 chmod /host/file mode 2775 chmod /host/a mkdir /host/a/own open /host/last wc mode 7640 fchmod lchmod /host/link",
      )
      const paths = ["new", "all", "run", "some", "bits", "file", "a", "a/own", "last"]
      return [said.filter(isAnswer), paths.map((path) => `${path} ${modeOf(tree, path)}`)]
    },
  },
  {
    name: "a file has the date that its program gives it",
    right: [
      ["date: 0", "date: 0", "times: 0", "open: 4", "open: 5", "futimes: 0", "open: 6"],
      true,
      true,
      true,
      true,
      true,
      true,
    ],
    options: WRITABLE,
    prepare: (tree) => tree.link("file", "link"),
    async got({ asks, tree }) {
      const before = seenAt(tree, "file")
      const said = await asks(
        "date /host/file 1600000000 123456789 date /host/link 1500000000 987654321 times /host/a open /host/between wc open /host/a/b/file . futimes open /host/later wc",
      )
      const [file, link] = ["file", "link"].map((path) => seenAt(tree, path))
      const directory = seenAt(tree, "a").mtimeNs
      const between = seenAt(tree, "between").mtimeNs
      const touched = seenAt(tree, "a/b/file")
      const later = seenAt(tree, "later").mtimeNs
      return [
        said,
        isNear(file!.mtimeNs, 1_600_000_000_123_456_789n),
        isNear(file!.atimeNs, before.atimeNs),
        isNear(link!.mtimeNs, 1_500_000_000_987_654_321n),
        directory >= before.mtimeNs && directory <= between,
        between <= touched.mtimeNs && touched.mtimeNs <= later,
        touched.atimeNs === touched.ctimeNs && touched.mtimeNs === touched.ctimeNs,
      ]
    },
  },
  {
    name: "a slash behind a name says that only a directory is meant",
    right: [
      [`unlink: ${NOT_A_DIRECTORY}`, `rename: ${NOT_A_DIRECTORY}`, `rename: ${NOT_A_DIRECTORY}`],
      INNER.concat("file: inside"),
    ],
    options: WRITABLE,
    async got({ asks, tree }) {
      const said = await asks(
        "unlink /host/file/ rename /host/file /host/x/ rename /host/file/ /host/x",
      )
      return [said, shapeOf(tree)]
    },
  },
  {
    name: "nobody makes a FIFO or a socket there",
    right: [`mkfifo: ${NOT_PERMITTED}`, `mkfifo: ${EXISTS}`, `mkfifo: ${NOT_THERE}`],
    options: WRITABLE,
    got: ({ asks }) => asks("mkfifo /host/fifo mkfifo /host/file mkfifo /host/none/fifo"),
  },
  {
    name: "a program of another user than the mount's owner changes only what others may change",
    right: [
      `mkdir: ${DENIED}`,
      `open: ${DENIED}`,
      `unlink: ${DENIED}`,
      `rename: ${DENIED}`,
      `truncate: ${DENIED}`,
      `chmod: ${NOT_PERMITTED}`,
      `times: ${DENIED}`,
      "times: 0",
      `date: ${NOT_PERMITTED}`,
      "open: 4",
      "write: 3",
      "unlink: 0",
      `unlink: ${NOT_PERMITTED}`,
      `rename: ${NOT_PERMITTED}`,
      `rename: ${NOT_PERMITTED}`,
      "rename: 0",
    ],
    options: { ...WRITABLE, owner: { uid: 0, gid: 0 } },
    prepare(tree) {
      fs.mkdirSync(tree.at("all"))
      fs.writeFileSync(tree.at("all/file"), "")
      fs.writeFileSync(tree.at("shared"), "")
      fs.chmodSync(tree.at("shared"), 0o666)
      fs.chmodSync(tree.at("all"), 0o1777)
      fs.chmodSync(tree.at("a"), 0o777)
    },
    got: ({ asks }) =>
      asks(
        "mkdir /host/new open /host/new wc unlink /host/file rename /host/file /host/a/x truncate /host/file chmod /host/shared times /host/file times /host/shared date /host/shared 1 1 open /host/a/new wc write new unlink /host/a/file unlink /host/all/file rename /host/all/file /host/a/x rename /host/a/new /host/all/file rename /host/a/new /host/all/new",
      ),
  },
  {
    name: "a program starts what another one has just written",
    right: ["access: 0\n", "one\ntwo\n"],
    options: WRITABLE,
    got: async ({ sh }) => [
      await sh("cp /usr/bin/asks /host/tool; /host/tool access /host/tool x"),
      await sh(
        "for word in one two; do printf '#!/bin/sh\necho '$word'\n' > /host/script; asks mode 755 chmod /host/script > /dev/null; /host/script; done",
      ),
    ],
  },
]
export const writeCases: readonly PageCase[] = CASES.map(asCase)
