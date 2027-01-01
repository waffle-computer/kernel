import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { EFAULT, ENOENT, ENOMEM, ENOTDIR } from "../packages/waffle/core/control/errno.ts"
import { wasiBuildConfiguration, wasiSysrootCommand } from "./program-build-tools.ts"
import { type Preview1Call, StockPaths } from "./program-wasi-paths.ts"

const AT_FDCWD = -2
const ENOTCAPABLE = 76
const PAGE = 65_536
const DIRECTORY = 3
const REGULAR = 4
const FILETYPE = 16

/** A host that notes which folder and which name each call gets. */
function host(answers: Readonly<Record<string, Preview1Call>> = {}) {
  const memory = new WebAssembly.Memory({ initial: 1 })
  const bytes = () => new Uint8Array(memory.buffer)
  const text = (at: number, length: number) =>
    Buffer.from(bytes().subarray(at, at + length)).toString()
  const seen: string[] = []
  const calls: Record<string, Preview1Call> = {
    path_unlink_file: (fd, at, length) => {
      seen.push(`unlink ${fd} ${text(Number(at), Number(length))}`)
      return 0
    },
    path_filestat_get: (_fd, _flags, _at, _length, output) => {
      bytes()[Number(output) + FILETYPE] = DIRECTORY
      return 0
    },
    path_rename: (from, old, oldLength, to, name, length) => {
      const [first, second] = [
        text(Number(old), Number(oldLength)),
        text(Number(name), Number(length)),
      ]
      seen.push(`rename ${from} ${first} ${to} ${second}`)
      return 0
    },
    ...answers,
  }
  return { memory, bytes, text, seen, calls }
}
function put(bytes: Uint8Array, at: number, name: string): [number, number] {
  const encoded = Buffer.from(name)
  bytes.set(encoded, at)
  return [at, encoded.length]
}

test("a path goes to the deepest folder that has it, and the memory stays as it was", () => {
  const { memory, bytes, seen, calls } = host()
  const folders = ["/", "/work", "/work/deep", "/other/"]
  const paths = new StockPaths(
    () => calls,
    () => memory,
    "/work/here",
    folders,
  )
  bytes().fill(0x41)
  const names = ["file", "/work/deep/file", "/worker", "../deep", "/other/./a", "/work", "ü"]
  for (const name of names) {
    const place = put(bytes(), 5000, name)
    const before = bytes().slice()
    assert.equal(paths.calls.path_unlink_file!(AT_FDCWD, ...place), 0)
    assert.deepEqual(bytes(), before, name)
  }
  assert.deepEqual(seen, [
    "unlink 4 here/file",
    "unlink 5 file",
    "unlink 3 worker",
    "unlink 5 .",
    "unlink 6 a",
    "unlink 4 .",
    "unlink 4 here/ü",
  ])
})

test("both names of a call are found, and a real descriptor is left alone", () => {
  const { memory, bytes, seen, calls } = host()
  const paths = new StockPaths(
    () => calls,
    () => memory,
    "/",
    ["."],
  )
  const [old, next] = [put(bytes(), 0, "old"), put(bytes(), 4, "/new")]
  assert.equal(paths.calls.path_rename!(AT_FDCWD, ...old, AT_FDCWD, ...next), 0)
  assert.equal(paths.calls.path_rename!(9, ...old, AT_FDCWD, ...next), 0)
  assert.deepEqual(seen, ["rename 3 old 3 new", "rename 9 old 3 new"])
})

test("a path cannot leave the directory of its descriptor", () => {
  const { memory, bytes, seen, calls } = host()
  const paths = new StockPaths(
    () => calls,
    () => memory,
    "/",
    ["/"],
  )
  assert.equal(paths.calls.path_unlink_file!(9, ...put(bytes(), 0, "a/../b")), 0)
  assert.equal(paths.calls.path_unlink_file!(9, ...put(bytes(), 0, "a/../../b")), ENOTCAPABLE)
  assert.deepEqual(seen, ["unlink 9 b"])
})

test("the directories above a folder are there, and nothing else in them", () => {
  const { memory, bytes, seen, calls } = host()
  const paths = new StockPaths(
    () => calls,
    () => memory,
    "/",
    ["/above/more/work"],
  )
  const unlink = paths.calls.path_unlink_file!
  assert.equal(unlink(AT_FDCWD, ...put(bytes(), 0, "/above/more/work/file")), 0)
  assert.equal(paths.chdir(...put(bytes(), 0, "above/more")), 0)
  assert.equal(unlink(AT_FDCWD, ...put(bytes(), 0, "work/other")), 0)
  assert.equal(unlink(AT_FDCWD, ...put(bytes(), 0, "other")), ENOENT)
  assert.deepEqual(seen, ["unlink 3 file", "unlink 3 other"])
})

test("the answer of a call is not lost with the memory that was lent", () => {
  const { memory, bytes, calls } = host({
    path_filestat_get: (_fd, _flags, _at, _length, output) => {
      bytes().fill(DIRECTORY, Number(output), Number(output) + 64)
      return 0
    },
  })
  const paths = new StockPaths(
    () => calls,
    () => memory,
    "/",
    ["/"],
  )
  const place = put(bytes(), 100, "a")
  assert.equal(paths.calls.path_filestat_get!(AT_FDCWD, 0, ...place, 0), 0)
  assert.deepEqual(bytes().slice(0, 65), new Uint8Array(65).fill(DIRECTORY, 0, 64))
})

test("an open asks for no more rights than the directory passes on", () => {
  const PASSED_ON = 0b0110n
  const seen: unknown[] = []
  const { memory, bytes, calls } = host({
    fd_fdstat_get: (_fd, output) => {
      new DataView(memory.buffer).setBigUint64(Number(output) + 16, PASSED_ON, true)
      return 0
    },
    path_open: (fd, _flags, _at, _length, _oflags, rights, inheriting) => {
      seen.push([fd, rights, inheriting])
      return 0
    },
  })
  const paths = new StockPaths(
    () => calls,
    () => memory,
    "/",
    ["/"],
  )
  const place = put(bytes(), 0, "file")
  const before = bytes().slice()
  for (const directory of [AT_FDCWD, 7])
    assert.equal(paths.calls.path_open!(directory, 0, ...place, 0, 0b1100n, -1n, 0, 64), 0)
  assert.deepEqual(seen, [
    [3, 0b0100n, PASSED_ON],
    [7, 0b0100n, PASSED_ON],
  ])
  assert.deepEqual(bytes(), before)
})

test("what cannot be found or read is refused", () => {
  const { memory, bytes, seen, calls } = host()
  const paths = new StockPaths(
    () => calls,
    () => memory,
    "/",
    ["/work"],
  )
  const unlink = paths.calls.path_unlink_file!
  assert.equal(unlink(AT_FDCWD, ...put(bytes(), 0, "/elsewhere")), ENOENT)
  assert.equal(unlink(AT_FDCWD, 0, 0), ENOENT)
  assert.equal(unlink(AT_FDCWD, PAGE - 1, 2), EFAULT)
  bytes().fill(0x61)
  put(bytes(), 0, "/work/")
  assert.equal(unlink(AT_FDCWD, 0, PAGE), ENOMEM)
  assert.deepEqual(seen, [])
})

test("chdir goes only to a folder", () => {
  let type = DIRECTORY
  const { memory, bytes, text, calls } = host({
    path_filestat_get: (_fd, _flags, at, length, output) => {
      if (text(Number(at), Number(length)).endsWith("missing")) return ENOENT
      bytes()[Number(output) + FILETYPE] = type
      return 0
    },
  })
  const paths = new StockPaths(
    () => calls,
    () => memory,
    "/",
    ["/"],
  )
  const present = () => {
    assert.equal(paths.getcwd(1000, 100, 2000), 0)
    return text(1000, new DataView(memory.buffer).getUint32(2000, true))
  }
  assert.equal(paths.chdir(...put(bytes(), 0, "work/ü")), 0)
  assert.equal(present(), "/work/ü")
  assert.equal(paths.chdir(...put(bytes(), 0, "../other/")), 0)
  assert.equal(present(), "/work/other")
  assert.equal(paths.chdir(...put(bytes(), 0, "missing")), ENOENT)
  type = REGULAR
  assert.equal(paths.chdir(...put(bytes(), 0, "file")), ENOTDIR)
  assert.equal(paths.chdir(PAGE, 1), EFAULT)
  assert.equal(present(), "/work/other")
})

const fixture = (name: string): string => resolve(import.meta.dirname, "fixtures", name)

/** Links a C program with `waffle-process.o` and the sysroot, and runs it in a folder that is `/work` there. */
function ran<T>(source: string, run: (program: string, work: string) => T): T {
  const root = resolve(import.meta.dirname, "..")
  const recipe = { root, waffle: resolve(root, "packages/waffle") }
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { cwd: root, stdio: "inherit" })
  const config = wasiBuildConfiguration(recipe, { profile: true })
  const scratch = mkdtempSync(resolve(root, ".build/wasi-command-paths-"))
  try {
    const [program, work] = [resolve(scratch, "main.wasm"), resolve(scratch, "work")]
    mkdirSync(work)
    execFileSync(config.linker, [
      `--target=${config.target}`,
      `--sysroot=${config.sysroot}`,
      "-xc",
      source,
      "-xnone",
      config.processObject,
      "-o",
      program,
    ])
    return run(program, work)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
/** The runner needs Node's WASI, which Bun's test runner does not provide. */
function inNode(work: string, cwd: string, program: string, ...args: string[]): string {
  const runner = resolve(import.meta.dirname, "program-wasi-command.ts")
  const options = ["--disable-warning=ExperimentalWarning", runner, "--cwd", cwd]
  return execFileSync("node", options.concat("--dir", `/work=${work}`, "--", program, args), {
    encoding: "latin1",
  })
}

test("a program finds its files from the working directory that it goes to", () => {
  const said = ran(fixture("working-directory.c"), (program, work) =>
    inNode(work, "/work", program),
  )
  assert.deepEqual(said.trim().split("\n"), [
    "/work",
    'mkdir("dir", 0755): ok',
    'close(open("dir/file", O_WRONLY | O_CREAT, 0644)): ok',
    'symlink("dir/file", "link"): ok',
    "8 dir/file",
    'stat("/work/link", &found): ok',
    'access("dir/file", R_OK): ok',
    'rename("dir/file", "/work/dir/moved"): ok',
    'chdir("dir"): ok',
    "/work/dir",
    'link("moved", "again"): ok',
    'unlink("moved"): ok',
    'chdir("again"): Not a directory',
    'chdir("missing"): No such file or directory',
    'unlink("../link"): ok',
    "entries: 1",
    'rmdir("../dir"): Directory not empty',
    'open("/elsewhere", O_RDONLY) < 0: No such file or directory',
  ])
})

test("a command that starts behind a link is in the folder that the link leads to", () => {
  const said = ran(fixture("working-directory.c"), (program, work) => {
    mkdirSync(`${work}/real/folder`, { recursive: true })
    symlinkSync("/work/real/folder", `${work}/link`)
    return inNode(work, "/work/link", program)
  })
  assert.equal(said.split("\n")[0], "/work/real/folder")
})

/** Folders, and links that Node lets no program make: absolute ones, and some that begin with `..`. */
function linkedFolders(folder: string, inside: string): void {
  mkdirSync(`${folder}/a/b/c`, { recursive: true })
  const links = {
    far: `${inside}/a/b/c`,
    absolute: `${inside}/a/file`,
    "a/up": "../a/b",
    "a/b/chain": "../../far",
  }
  for (const [name, text] of Object.entries(links)) symlinkSync(text, `${folder}/${name}`)
}

test("paths through links lead where they lead on Linux", () => {
  const source = fixture("linked-paths.c")
  const { ours, linux } = ran(source, (program, work) => {
    const native = `${program}.native`
    execFileSync("cc", ["-D_GNU_SOURCE", source, "-o", native])
    linkedFolders(`${work}/ours`, "/work/ours")
    linkedFolders(`${work}/linux`, `${work}/linux`)
    return {
      ours: inNode(work, "/", program, "/work/ours"),
      linux: execFileSync(native, [`${work}/linux`], { encoding: "latin1" }),
    }
  })
  assert.deepEqual(ours.split("\n"), linux.split("\n"))
  assert.match(ours, /^near\/\.\.\/file: a\/b\/file$/m)
})
