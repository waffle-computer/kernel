import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { cp, lstat, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { packRuntime } from "./pack-runtime.ts"
import { REWRITTEN } from "./packed-source/program.ts"
import { runOwned, startOwned } from "./owned-command.ts"

const USAGE =
  "Usage: bun scripts/test-installed.ts [--archive TGZ] COMMAND...\n" +
  "Runs a test command from this package against the packed runtime, outside the repository."

const packageRoot = resolve(import.meta.dir, "..")
const repository = resolve(packageRoot, "../..")
/** Where the package sits in the repository, so its tests find it at the paths they import. */
const PACKAGE = "packages/waffle"
const COMMAND_TIMEOUT_MS = 1_800_000

async function repositoryFiles(signal: AbortSignal): Promise<string[]> {
  const { exitCode, stdout } = await startOwned(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: repository, output: "pipe", signal, timeoutMs: 60_000 },
  ).result
  assert.equal(exitCode, 0, "Could not list the repository's files")
  return stdout.split("\0").filter((path) => path && existsSync(join(repository, path)))
}

const isRuntimeSource = (path: string) =>
  path.endsWith(".ts") && REWRITTEN.some((directory) => path.startsWith(`${PACKAGE}/${directory}/`))

/** Copies the tests and their tools, but none of the runtime source the archive replaces. */
async function copyTests(destination: string, signal: AbortSignal): Promise<void> {
  const files = (await repositoryFiles(signal)).filter((path) => !isRuntimeSource(path))
  for (const path of files) {
    const target = join(destination, path)
    await mkdir(dirname(target), { recursive: true })
    const link = (await lstat(join(repository, path))).isSymbolicLink()
    await cp(join(repository, path), target, { verbatimSymlinks: link })
  }
}

async function packedArchive(scratch: string): Promise<string> {
  packRuntime(scratch)
  const [archive] = Array.from(new Bun.Glob("*.tgz").scanSync({ cwd: scratch, absolute: true }))
  assert.ok(archive, "Packing wrote no archive")
  return archive
}

/** Lays the archive out where the tests import it, with its own install of every dependency. */
async function installArchive(archive: string, copy: string, signal: AbortSignal): Promise<string> {
  await copyTests(copy, signal)
  const installed = join(copy, PACKAGE)
  const steps = [
    ["tar", "-xzf", archive, "-C", installed, "--strip-components=1"],
    [process.execPath, "install", "--frozen-lockfile", "--ignore-scripts", "--no-progress"],
  ]
  for (const step of steps) await runOwned(step, { cwd: copy, signal })
  return installed
}

/** Everything after our own option is the command, whose options are not ours to read. */
function readArguments(args: readonly string[]): { archive?: string; command: readonly string[] } {
  const [option, archive, ...command] = args
  return option === "--archive" ? { archive, command } : { command: args }
}

const { archive: given, command } = readArguments(process.argv.slice(2))
assert.ok(command.length > 0, USAGE)

const stopped = new AbortController()
const stop = () => stopped.abort()
process.once("SIGINT", stop)
process.once("SIGTERM", stop)
const scratch = await mkdtemp(join(tmpdir(), "waffle-installed-"))
try {
  const archive = given ? resolve(given) : await packedArchive(scratch)
  const cwd = await installArchive(archive, join(scratch, "copy"), stopped.signal)
  await runOwned(command.slice(), {
    cwd,
    env: { ...process.env, GPU_FIXTURE_SOURCE_ROOT: packageRoot },
    signal: stopped.signal,
    timeoutMs: COMMAND_TIMEOUT_MS,
  })
} finally {
  await rm(scratch, { recursive: true, force: true })
  process.removeListener("SIGINT", stop)
  process.removeListener("SIGTERM", stop)
}
