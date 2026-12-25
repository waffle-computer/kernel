import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { EFAULT, ENOENT, ENOMEM, ENOTDIR } from "../packages/waffle/core/control/errno.ts"
import { wasiBuildConfiguration, wasiSysrootCommand } from "./program-build-tools.ts"
import { type Preview1Call, StockPaths } from "./program-wasi-paths.ts"

const AT_FDCWD = -2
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
  const names = ["file", "/work/deep/file", "/worker", "../deep", "/other/a/", "/work", "ü"]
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
    "unlink 4 here/../deep",
    "unlink 6 a/",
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

const PROGRAM = `#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#define TRY(call) printf("%s: %s\\n", #call, (call) == 0 ? "ok" : strerror(errno))
int main(void) {
  char name[64], target[64] = "";
  struct stat found;
  printf("%s\\n", getcwd(name, sizeof name));
  TRY(mkdir("dir", 0755));
  TRY(close(open("dir/file", O_WRONLY | O_CREAT, 0644)));
  TRY(symlink("dir/file", "link"));
  printf("%zd %s\\n", readlink("link", target, sizeof target - 1), target);
  TRY(stat("/work/link", &found));
  TRY(access("dir/file", R_OK));
  TRY(rename("dir/file", "/work/dir/moved"));
  TRY(chdir("dir"));
  printf("%s\\n", getcwd(name, sizeof name));
  TRY(link("moved", "again"));
  TRY(unlink("moved"));
  TRY(chdir("again"));
  TRY(chdir("missing"));
  TRY(unlink("../link"));
  int entries = 0;
  DIR *dir = opendir(".");
  for (struct dirent *entry; dir && (entry = readdir(dir));) entries += entry->d_name[0] != '.';
  printf("entries: %d\\n", entries);
  TRY(rmdir("../dir"));
  TRY(open("/elsewhere", O_RDONLY) < 0);
  return 0;
}
`

test("a program finds its files from the working directory that it goes to", () => {
  const root = resolve(import.meta.dirname, "..")
  const recipe = { root, waffle: resolve(root, "packages/waffle") }
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { cwd: root, stdio: "inherit" })
  const config = wasiBuildConfiguration(recipe, { profile: true })
  const scratch = mkdtempSync(resolve(root, ".build/wasi-command-paths-"))
  try {
    const [main, program, work] = ["main.c", "main.wasm", "work"].map((name) =>
      resolve(scratch, name),
    ) as [string, string, string]
    writeFileSync(main, PROGRAM)
    mkdirSync(work)
    execFileSync(config.linker, [
      `--target=${config.target}`,
      `--sysroot=${config.sysroot}`,
      main,
      config.processObject,
      "-o",
      program,
    ])
    // The runner needs Node's WASI, which Bun's test runner does not provide.
    const flags = ["--disable-warning=ExperimentalWarning"]
    const runner = resolve(import.meta.dirname, "program-wasi-command.ts")
    const said = execFileSync(
      "node",
      flags.concat(runner, "--cwd", "/work", "--dir", `/work=${work}`, "--", program),
      { encoding: "utf8" },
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
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
