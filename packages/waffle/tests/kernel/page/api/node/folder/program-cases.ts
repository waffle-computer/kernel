/**
 * What programs see of a folder of the computer, through the calls of a C library. The first file that a program opens has the
 * number 4: 3 is the C library's own.
 */
import * as fs from "node:fs"
import { createServer } from "node:net"
import { USER } from "../../../../../../kernel/tables/layout.ts"
import { MOST_LINKS } from "../../../../../../kernel/node/folder/core.ts"
import type { PageCase } from "../../case.ts"
import { asCase, type FolderCase } from "./mounted.ts"
import type { Tree } from "./tree.ts"

const MANY = 5000
const MANY_SUM = (MANY * (MANY - 1)) / 2
const FIRST = 10
/** So each line is 8 bytes long, and whoever reads whole pages reads whole lines. */
const FIRST_LINE = 1_000_000
const LINES = 1 << 17
const fillMany = (tree: Tree): void => {
  fs.mkdirSync(tree.at("many"))
  for (let i = 0; i < MANY; i++) fs.writeFileSync(tree.at(`many/n${i}`), "")
}
/** The sum of the numbers in the names of a listing. */
const sumOf = (names: string): number =>
  Array.from(names.matchAll(/\bn(\d+)\b/g), ([, number]) => Number(number)).reduce(
    (sum, number) => sum + number,
    0,
  )
/** Further than any file of the kernel's own store can reach. */
const FAR = 5 * 1024 ** 3
const fillFar = (tree: Tree): void => {
  const file = fs.openSync(tree.at("far"), "w")
  fs.writeSync(file, "beyond", FAR)
  fs.closeSync(file)
}
const TOO_FAR = "Value too large for data type"
/** Whom no program is. */
const STRANGER = 5
const mode = (path: string, bits: number): void => fs.chmodSync(path, bits)
const NOT_THERE = "No such file or directory"
const READ_ONLY = "Read-only file system"
const LOOP = "Symbolic link loop"
const DENIED = "Permission denied"
const NOT_OPEN = "Bad file descriptor"
/** Two chains of so many links are more than one path may follow. */
const CHAIN = MOST_LINKS / 2
/** To leave the folder counts as one more. */
const TWICE_OUT = 2

const CASES: readonly FolderCase[] = [
  {
    name: "a file is read from its start, at a place, and as a map",
    right: [
      "open: 4",
      "read: inside",
      "read: 0",
      "seek: 2",
      "read: si",
      "pread: nsi",
      "seek: 4",
      "seek: 5",
      "seek: Invalid argument",
      "seek: 5",
      "map: inside",
      "poll: 3",
      `write: ${NOT_OPEN}`,
      `pwrite: ${NOT_OPEN}`,
      "fsync: 0",
      "pread: 0",
      "pread: 0",
      "pread: Invalid argument",
    ],
    got: ({ asks }) =>
      asks(
        "open /host/a/file . read 100 read 100 seek 2 s read 2 pread 3 1 seek 0 c seek -1 e seek -9 c seek 0 c map 6 poll write x pwrite x 0 fsync pread 5 100 pread 5 1152921504606846976 pread 5 -1",
      ),
  },
  {
    name: "a program that could share files gets a copy of one in the folder, and can't change it through a map",
    options: { readOnly: false },
    prepare: fillFar,
    right: [
      "reads: stored",
      "changes: stored",
      `reads: ${TOO_FAR}`,
      `changes: ${TOO_FAR}`,
      "reads: inside",
      "changes: Not supported",
      "reads: beyond",
      "changes: Not supported",
      "reads: No such device",
      `changes: ${DENIED}`,
      "",
    ].join("\n"),
    got: ({ sh }) =>
      sh(
        `printf stored > /work/own; folder-maps /work/own 0 /work/own ${FAR} /host/a/file 0 /host/far ${FAR} /host/a 0`,
      ),
  },
  {
    name: "a file and its position belong to a process and its children together",
    right: [
      "open: 4",
      "read: in",
      "dup: 5",
      "fork: child",
      "read: si",
      "use: 5",
      "read: d",
      "fork: parent",
      "read: e",
      "use: 5",
      "read: 0",
    ],
    async got({ asks }) {
      return asks("open /host/a/file . read 2 dup 4 fork read 2 use 5 read 1")
    },
  },
  {
    name: "an open file goes along when its program starts another, but not with O_CLOEXEC",
    right: [
      "open: 4",
      "flags: r",
      "open: 5",
      "flags: rq",
      "use: 4",
      "read: in",
      "use: 5",
      `read: ${NOT_OPEN}`,
    ],
    got: ({ asks }) =>
      asks("open /host/file . flags open /host/a/file qe flags exec use 4 read 2 use 5 read 2"),
  },
  {
    name: "processes that read an open file together get each piece of it once",
    right: `${LINES}\n`,
    prepare: (tree) =>
      fs.writeFileSync(
        tree.at("lines"),
        Array.from({ length: LINES }, (_, i) => `${FIRST_LINE + i}\n`).join(""),
      ),
    got: ({ sh }) =>
      sh(
        "exec 8< /host/lines; for i in 1 2 3 4; do cat <&8 > /work/$i & done; wait; cat /work/[1-4] | sort -u | wc -l",
      ),
  },
  {
    name: "`stat` tells the file's own numbers, but not the bits that give rights",
    right: [
      "stat: f 751 1000:1000 links 2 size 6 changed 1600000000.500000000",
      "lstat: l 777 1000:1000 links 1 size 4",
      "stat: f 751 1000:1000 links 2 size 6 changed 1600000000.500000000",
      "open: 4",
      "fstat: f 751 1000:1000 links 2 size 6 changed 1600000000.500000000",
      "same: same, same disk",
      "same: another, same disk",
      "same: another, another disk",
      "room: right, forbids 1",
      "readlink: file",
      "readlink: Invalid argument",
    ],
    prepare(tree) {
      mode(tree.at("file"), 0o6751)
      fs.linkSync(tree.at("file"), tree.at("other"))
      fs.utimesSync(tree.at("file"), 1, 1_600_000_000.5)
      tree.link("file", "link")
    },
    async got({ asks }) {
      const lines = await asks(
        "stat /host/file lstat /host/link stat /host/link open /host/link . fstat same /host/file /host/other same /host/file /host/a/file same /host/file /usr/bin/asks room /host/a readlink /host/link readlink /host/file",
      )
      return lines.map((line) => (line.startsWith("lstat") ? line.replace(/ changed.*/, "") : line))
    },
  },
  {
    name: "a FIFO, a socket and a device are seen, and nobody opens them",
    right: [
      "stat: p",
      "open: No such device or address",
      "stat: s",
      "open: No such device or address",
      "open: 4",
      "fstat: p",
      `read: ${NOT_OPEN}`,
    ],
    prepare: (tree) => tree.fifo("fifo"),
    async got({ asks, tree }) {
      const server = createServer()
      await new Promise<void>((resolve) => server.listen(tree.at("socket"), resolve))
      try {
        const lines = await asks(
          "stat /host/fifo open /host/fifo . stat /host/socket open /host/socket . open /host/fifo p fstat read 1",
        )
        return lines.map((line) => line.replace(/^(\w*stat: .) .*/, "$1"))
      } finally {
        await new Promise((resolve) => server.close(resolve))
      }
    },
  },
  {
    name: "a path begins at an open directory or at the working directory",
    right: [
      "open: 4",
      "at: 4",
      "open: 5",
      "read: inside",
      "open: 6",
      "lstat: d",
      "stat: d",
      "access: 0",
      "chdir: 0",
      "cwd: /host/a/b",
      "readlink: /host/a/b",
      "readlink: /host/a/b/file",
      "open: 7",
      "read: inside",
      "use: 6",
      "fchdir: 0",
      "cwd: /host",
      "chdir: 0",
      "cwd: /",
    ],
    async got({ asks }) {
      const lines = await asks(
        "open /host/a dp at 4 open b/file . read 9 open .. p lstat . stat b/../../a access ../file r chdir /host/a/b cwd readlink /proc/self/cwd readlink /proc/self/fd/5 open /proc/self/fd/5 . read 9 use 6 fchdir cwd chdir .. cwd",
      )
      return lines.map((line) => line.replace(/^(\w*stat: .) .*/, "$1"))
    },
  },
  {
    name: "links and `..` that leave the folder lead to the program's own files",
    right: [
      "own\nown\nown\n",
      `cat: /host/out: ${NOT_THERE}\ncat: /host/beside: ${NOT_THERE}\n`,
      "decoy\n",
    ],
    prepare(tree) {
      tree.link("/work/own", "absolute")
      tree.link("../work/own", "up")
      tree.link(`${tree.outside}/file`, "out")
      tree.link("../outside/file", "beside")
    },
    async got({ sh, tree: { outside } }) {
      const own = await sh(
        "echo own > /work/own; cat /host/absolute /host/up; cd /host/a; cat ../../work/own",
      )
      const none = await sh("cat /host/out /host/beside")
      const decoy = await sh(`mkdir -p ${outside}; echo decoy > ${outside}/file; cat /host/out`)
      return [own, none, decoy]
    },
  },
  {
    name: "a working directory follows its folder, and outside of the mount it has no name",
    right: [
      "chdir: 0",
      "wait: 1",
      "cwd: /host/z/b",
      "stat: d",
      "wait: 1",
      `cwd: ${NOT_THERE}`,
      `stat: ${NOT_THERE}`,
      `open: ${NOT_THERE}`,
      "open: 4",
      "read: inside",
      "wait: 1",
      `cwd: ${NOT_THERE}`,
      `open: ${NOT_THERE}`,
      "chdir: 0",
      "cwd: /host",
    ],
    async got({ asks, tree }) {
      const lines = await asks(
        "chdir /host/a/b wait cwd stat .. wait cwd stat .. open ../file . open file . read 9 wait cwd open file . chdir /host cwd",
        [
          () => fs.renameSync(tree.at("a"), tree.at("z")),
          () => fs.renameSync(tree.at("z"), `${tree.scratch}/z`),
          () => fs.rmSync(`${tree.scratch}/z`, { recursive: true }),
        ],
      )
      return lines.map((line) => line.replace(/^(\w*stat: .) .*/, "$1"))
    },
  },
  {
    name: "a path that goes in and out of the folder for ever is an error",
    right: ["symlink: 0", `open: ${LOOP}`, `open: ${LOOP}`],
    prepare: (tree) => tree.link("/work/round", "round"),
    got: ({ asks }) =>
      asks("symlink /host/round /work/round open /host/round . open /work/round ."),
  },
  {
    name: "a path may follow so many links in all, however often it leaves the folder",
    right: ["open: 4", "read: inside", `open: ${LOOP}`],
    prepare(tree) {
      for (const [chain, end] of Object.entries({ first: `second${CHAIN}`, second: "file" })) {
        // Each link stays in the folder but for the first one, which says a path of the system.
        tree.link(`/host/${end}`, `${chain}1`)
        for (let i = 2; i <= CHAIN; i++) tree.link(`${chain}${i - 1}`, `${chain}${i}`)
      }
    },
    got: ({ asks }) =>
      asks(`open /host/first${CHAIN - TWICE_OUT} . read 9 open /host/first${CHAIN} .`),
  },
  {
    name: "a working directory that was deleted has no name",
    right: ["chdir: 0", "wait: 1", `cwd: ${NOT_THERE}`, `open: ${NOT_THERE}`],
    got: ({ asks, tree }) =>
      asks("chdir /host/a/b wait cwd open file .", [
        () => fs.rmSync(tree.at("a/b"), { recursive: true }),
      ]),
  },
  {
    name: "an open file that was deleted can still be read",
    right: [
      "open: 4",
      "wait: 1",
      `stat: ${NOT_THERE}`,
      "read: inside",
      "readlink: /host/a/file (deleted)",
    ],
    got: ({ asks, tree }) =>
      asks("open /host/a/file . wait stat /host/a/file read 9 readlink /proc/self/fd/4", [
        () => fs.unlinkSync(tree.at("a/file")),
      ]),
  },
  {
    name: "each name of a large directory is told once",
    right: ["open: 4", "dir: 0", `count: ${MANY + 2} names, ${MANY_SUM}`],
    prepare: fillMany,
    got: ({ asks }) => asks("open /host/many d dir count"),
  },
  {
    name: "so are the names that stay while others come and go, also when a child goes on",
    right: MANY_SUM,
    prepare: fillMany,
    async got({ asks, tree }) {
      const lines = await asks(`open /host/many d dir names ${FIRST} wait fork count`, [
        () => {
          for (let i = 0; i < MANY; i++) fs.writeFileSync(tree.at(`many/other${i}`), "")
        },
      ])
      const [first, rest] = ["names", "count"].map((word) =>
        lines.find((line) => line.startsWith(word))!,
      )
      return sumOf(first!) + Number(rest!.split(", ")[1])
    },
  },
  {
    name: "a listing goes on from a place that the program has noted",
    right: [`${MANY + 2 - FIRST} names`, true],
    prepare: fillMany,
    async got({ asks }) {
      const lines = await asks(`open /host/many d dir skip ${FIRST} tell count back count`)
      const [first, again] = lines.filter((line) => line.startsWith("count: "))
      return [again!.slice("count: ".length).split(",")[0], first === again]
    },
  },
  {
    name: "epoll takes no files and directories, which are always ready",
    right: [
      "open: 4",
      "epoll: Operation not permitted",
      "open: 5",
      "epoll: Operation not permitted",
    ],
    got: ({ asks }) => asks("open /host/a/file . epoll open /host/a d epoll"),
  },
  {
    name: "a listing that begins again shows what is there now",
    right: ["open: 4", "dir: 0", "count: 4 names, 0", "wait: 1", "dir: 0", "count: 5 names, 0"],
    got: ({ asks, tree }) =>
      asks("open /host/a d dir count wait dir count", [
        () => fs.writeFileSync(tree.at("a/other"), ""),
      ]),
  },
  {
    name: "a listing doesn't tell names that are gone",
    right: "few",
    prepare: fillMany,
    async got({ asks, tree }) {
      const lines = await asks(`open /host/many d dir names ${FIRST} wait count`, [
        () => {
          for (let i = 0; i < MANY; i++) fs.unlinkSync(tree.at(`many/n${i}`))
        },
      ])
      // The C library had some already.
      const left = Number(/count: (\d+)/.exec(lines.at(-1)!)![1])
      return left < MANY / 2 ? "few" : left
    },
  },
  {
    name: "a name that isn't UTF-8 stays as it is",
    right: ["open: 4\ndir: 0\nnames: ./ ../ caf<e9> \n", "inside"],
    prepare(tree) {
      fs.mkdirSync(tree.at("bytes"))
      fs.writeFileSync(Buffer.from(tree.at("bytes/caf\u00e9"), "latin1"), "inside")
    },
    got: async ({ sh }) => [
      await sh("asks open /host/bytes d dir names 9"),
      await sh("cat /host/bytes/caf*"),
    ],
  },
  {
    name: "nobody changes anything in a folder that is mounted with readOnly",
    right: [
      `open: ${READ_ONLY}`,
      `open: ${READ_ONLY}`,
      `open: ${READ_ONLY}`,
      `open: ${READ_ONLY}`,
      "open: File exists",
      "open: Is a directory",
      "open: Is a directory",
      `mkdir: ${READ_ONLY}`,
      "mkdir: File exists",
      `mkdir: ${NOT_THERE}`,
      `rmdir: ${READ_ONLY}`,
      `unlink: ${READ_ONLY}`,
      `symlink: ${READ_ONLY}`,
      "symlink: File exists",
      `link: ${READ_ONLY}`,
      `rename: ${READ_ONLY}`,
      `chmod: ${READ_ONLY}`,
      `truncate: ${READ_ONLY}`,
      `times: ${READ_ONLY}`,
      `access: ${READ_ONLY}`,
      "open: 4",
      `futimes: ${READ_ONLY}`,
      "ftruncate: Invalid argument",
      "a file",
      "inside",
    ],
    async got({ asks, tree }) {
      const said = await asks(
        "open /host/new wc open /host/a/file w open /host/a/file t open /host/a/file bt open /host/a/file wcx open /host/a w open /host/a c mkdir /host/new mkdir /host/a mkdir /host/none/new rmdir /host/a unlink /host/file symlink x /host/new symlink x /host/file link /host/file /host/new rename /host/file /host/new chmod /host/file truncate /host/file times /host/file access /host/file w open /host/file . futimes ftruncate",
      )
      const names = fs.readdirSync(tree.top).toSorted().join(" ")
      return said.concat(names, fs.readFileSync(tree.at("file"), "utf8"))
    },
  },
  {
    name: "what can't be opened says why, as on Linux",
    right: [
      "open: Not a directory",
      `open: ${LOOP}`,
      `open: ${NOT_THERE}`,
      "open: Not a directory",
      "open: Not a directory",
      `open: ${DENIED}`,
      `open: ${NOT_THERE}`,
      "open: 4",
      "fstat: l",
      "open: 5",
      "read: Is a directory",
      "pread: Is a directory",
      `access: ${DENIED}`,
      "access: 0",
      "open: File exists",
      "open: Is a directory",
      "chdir: Not a directory",
      `chdir: ${DENIED}`,
      "open: 6",
      `seek: ${NOT_OPEN}`,
      `fsync: ${NOT_OPEN}`,
      `pread: ${NOT_OPEN}`,
    ],
    prepare(tree) {
      tree.link("none", "link")
      fs.mkdirSync(tree.at("closed"), 0o600)
      fs.writeFileSync(tree.at("shut"), "")
      mode(tree.at("shut"), 0)
    },
    async got({ asks }) {
      const lines = await asks(
        "open /host/a/file d open /host/link n open /host/link . open /host/file/ . open /host/file/x . open /host/shut . open /host/none/x . open /host/link pn fstat open /host/a . read 1 pread 1 0 access /host/file x access /host/a rx open /host/link wcx open /host/a wc chdir /host/file chdir /host/closed open /host/file p seek 0 s fsync pread 1 0",
      )
      return lines.map((line) => line.replace(/^(\w*stat: .) .*/, "$1"))
    },
  },
  {
    name: "a program of another user than the mount's owner has the rights of others",
    right: [
      "stat: f 640 0:0",
      `open: ${DENIED}`,
      `access: ${DENIED}`,
      "open: 4",
      "read: inside",
      `open: ${DENIED}`,
      "wait: 1",
      "stat: d 710 0:0",
      `stat: ${DENIED}`,
    ],
    options: { owner: { uid: 0, gid: 0 } },
    prepare(tree) {
      mode(tree.at("file"), 0o640)
      mode(tree.at("a/file"), 0o644)
      mode(tree.at("a/b"), 0o750)
    },
    async got({ asks, tree }) {
      const lines = await asks(
        "stat /host/file open /host/file . access /host/file r open /host/a/file . read 9 open /host/a/b/c/file . wait stat /host stat /host/file",
        [() => mode(tree.top, 0o710)],
      )
      return lines.map((line) => line.replace(/^(stat: \S+ \S+ \S+).*/, "$1"))
    },
  },
  {
    name: "when only the group is the mount owner's, a program has the rights of the group",
    right: ["open: 4", `open: ${DENIED}`],
    options: { owner: { uid: STRANGER, gid: USER } },
    prepare(tree) {
      mode(tree.at("file"), 0o640)
      mode(tree.at("a/file"), 0o604)
    },
    got: ({ asks }) => asks("open /host/file . open /host/a/file ."),
  },
  {
    name: "when only the user is the mount's owner, a program has the rights of the owner",
    right: ["open: 4", `open: ${DENIED}`],
    options: { owner: { uid: USER, gid: STRANGER } },
    prepare(tree) {
      mode(tree.at("file"), 0o400)
      mode(tree.at("a/file"), 0o044)
    },
    got: ({ asks }) => asks("open /host/file . open /host/a/file ."),
  },
  {
    name: "the folder itself is seen as it is now",
    right: ["stat: d 750", "wait: 1", "stat: d 711"],
    prepare: ({ top }) => mode(top, 0o750),
    async got({ asks, tree }) {
      const lines = await asks("stat /host wait stat /host", [() => mode(tree.top, 0o711)])
      return lines.map((line) => line.replace(/^(stat: \S+ \S+).*/, "$1"))
    },
  },
]
export const programCases: readonly PageCase[] = CASES.map(asCase)
