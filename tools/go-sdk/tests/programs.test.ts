import { afterAll, expect, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Runtime } from "../../../packages/waffle/index.ts"
import { startOwned } from "../../../packages/waffle/scripts/owned-command.ts"
import { withCommand } from "../../rust-sdk/command.ts"
import {
  buildForThisComputer,
  buildForWaffle,
  Library,
  plainGo,
  sdk,
  withChangedTests,
} from "./build.ts"
import { LAUNCHES, recording, type Launch } from "./launches.ts"

const RUN_CAP_MS = 300_000
const TEST_CAP_MS = 900_000
const OUTPUT_LIMIT = 16 * 1024 * 1024
/** Set it to write the recordings of Linux again. */
const RECORD = "GO_SDK_RECORD"
const RIGHTS = join(import.meta.dir, "rights")
const FOLDER = join(import.meta.dir, "folder")
const RELATIVE = join(import.meta.dir, "relative")
const RECORDED = "linux.txt"
const recorded = (program: string): string => readFileSync(join(program, RECORDED), "utf8")
const scratch = mkdtempSync(join(tmpdir(), "waffle-go-programs-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const decoder = new TextDecoder()

interface Start {
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
}

async function outputOnWaffle(runtime: Runtime, path: string, start: Start): Promise<string> {
  const { args, cwd, env } = start
  const { exit, stdout, stderr } = await runtime.run(path, args, {
    cwd,
    env,
    deadlineMs: RUN_CAP_MS,
  })
  expect(decoder.decode(stderr.bytes)).toBe("")
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  return decoder.decode(stdout.bytes)
}

async function outputOnLinux(program: string, { args, cwd, env }: Start): Promise<string> {
  const { exitCode, stdout } = await startOwned(
    // The shell sets PWD, and env(1) starts again with nothing.
    ["sh", "-c", 'umask 022; exec env -i "$@"', "sh"]
      .concat(Object.entries(env).map(([name, value]) => `${name}=${value}`))
      .concat(program, args),
    { cwd, env: process.env, timeoutMs: RUN_CAP_MS, output: "pipe" },
  ).result
  expect(exitCode).toBe(0)
  return stdout
}

/** Runs a program that works in the folder of its first argument. */
async function onceOnWaffle(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  let output = ""
  await withCommand("/usr/bin/once", bytes, async (runtime) => {
    output = await outputOnWaffle(runtime, "/usr/bin/once", { args: ["/tmp"], cwd: "/", env: {} })
  })
  return output
}

async function onceOnLinux(source: string): Promise<string> {
  const folder = mkdtempSync(join(scratch, "once-"))
  const program = join(folder, "program")
  await buildForThisComputer(source, program)
  return outputOnLinux(program, { args: [folder], cwd: scratch, env: {} })
}

const startOf = ({ pwd, args }: Launch, top: string): Start => ({
  args: [top].concat(args),
  cwd: `${top}/here`,
  env: pwd ? { PWD: pwd(top) } : {},
})

async function folderOnWaffle(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const printed: string[] = []
  await withCommand("/usr/bin/folder", bytes, async (runtime) => {
    for (const [index, launch] of LAUNCHES.entries()) {
      const top = `/tmp/${index}`
      for (const name of ["here", "before"]) await runtime.filesystem.mkdirp(`${top}/${name}`)
      const root = await runtime.filesystem.root(top)
      await root.symlink("here", "way")
      await root.close()
      printed.push(await outputOnWaffle(runtime, "/usr/bin/folder", startOf(launch, top)))
    }
  })
  return recording(printed)
}

async function folderOnLinux(source: string): Promise<string> {
  const program = join(scratch, "folder")
  await buildForThisComputer(source, program)
  const printed: string[] = []
  for (const [index, launch] of LAUNCHES.entries()) {
    const top = join(scratch, `folder-${index}`)
    for (const name of ["here", "before"]) mkdirSync(join(top, name), { recursive: true })
    symlinkSync("here", join(top, "way"))
    printed.push(await outputOnLinux(program, startOf(launch, top)))
  }
  return recording(printed)
}

const PROGRAMS = [
  {
    name: "sees and changes rights",
    source: RIGHTS,
    onWaffle: onceOnWaffle,
    onLinux: onceOnLinux,
  },
  {
    name: "knows its folder",
    source: FOLDER,
    onWaffle: folderOnWaffle,
    onLinux: folderOnLinux,
  },
  {
    name: "works where its path doesn't lead",
    source: RELATIVE,
    onWaffle: onceOnWaffle,
    onLinux: onceOnLinux,
  },
]

test.each(PROGRAMS)(
  "a Go program $name as on Linux, and only with the overlay",
  async ({ source, onWaffle }) => {
    const output = join(scratch, "program.wasm")
    const withOverlay = await buildForWaffle(sdk, ["build"], { cwd: source, output })
    const without = await buildForWaffle(plainGo(scratch), ["build"], { cwd: source, output })
    expect(await onWaffle(withOverlay)).toBe(recorded(source))
    expect(await onWaffle(without)).not.toBe(recorded(source))
  },
  TEST_CAP_MS,
)

test.skipIf(process.platform !== "linux").each(PROGRAMS)(
  "the recording of the program that $name is what Linux says",
  async ({ source, onLinux }) => {
    const output = await onLinux(source)
    if (process.env[RECORD]) writeFileSync(join(source, RECORDED), output)
    expect(output).toBe(recorded(source))
  },
  TEST_CAP_MS,
)

const PACKAGES = ["internal/syscall/unix", "io/fs", "os", "syscall"] as const
const GUEST_GOROOT = "/usr/local/go"
/** What the tests read besides their own package. */
const GOROOT_FILES = ["CONTRIBUTING.md", "LICENSE", "go.env"]

/** The tests of Go that fail on Waffle with all or some of their parts, and why. */
const FAILURES: Readonly<Record<string, string>> = {
  TestChown: "no call changes an owner",
  TestFileChown: "no call changes an owner",
  TestRootChown: "no call changes an owner",
  "TestRootConsistencyRename/from/symlink_slash":
    "rename refuses link/ with ENOTDIR, as on Linux, where Go skips this part",
  TestRootLchown: "no call changes an owner",
  TestSeek: "a file has at most 4,299,190,272 bytes, and it seeks to 8 GiB",
}

async function copyIn(runtime: Runtime, from: string, to: string): Promise<void> {
  if (!statSync(from).isDirectory())
    return runtime.filesystem.writeFile(to, new Uint8Array(readFileSync(from)))
  await runtime.filesystem.mkdirp(to)
  for (const name of readdirSync(from)) await copyIn(runtime, join(from, name), `${to}/${name}`)
}

/** Runs the tests of one package in its folder of the Go sources, and gives what `-test.v` prints. */
async function runGoTests(bytes: Uint8Array<ArrayBuffer>, path: string): Promise<string> {
  const cwd = `${GUEST_GOROOT}/src/${path}`
  let output = ""
  await withCommand("/usr/bin/go.test", bytes, async (runtime) => {
    await copyIn(runtime, join(sdk.goroot, "src", path), cwd)
    for (const file of GOROOT_FILES)
      await copyIn(runtime, join(sdk.goroot, file), `${GUEST_GOROOT}/${file}`)
    // GOWASIRUNTIME lifts the skips for faults of wasmtime. PWD is missing on purpose.
    const env = { GOROOT: GUEST_GOROOT, GOWASIRUNTIME: "waffle", TMPDIR: "/tmp" }
    const { exit, stdout } = await runtime.run("/usr/bin/go.test", ["-test.v"], {
      cwd,
      env,
      deadlineMs: RUN_CAP_MS,
      stdout: { limitBytes: OUTPUT_LIMIT },
    })
    expect(stdout.truncated).toBe(false)
    output = decoder.decode(stdout.bytes)
    // Status 1 says that a test failed. A crash has another one.
    expect(exit?.status).toBeOneOf([0, 1])
  })
  return output
}

const Verdict = { Passed: "PASS", Failed: "FAIL" } as const
type Verdict = (typeof Verdict)[keyof typeof Verdict]
const namesOf = (output: string, verdict: Verdict): string[] =>
  Array.from(output.matchAll(new RegExp(`^ *--- ${verdict}: (\\S+)`, "gm")), ([, name]) => name!)

const isPartOf = (name: string, whole: string): boolean =>
  name === whole || name.startsWith(`${whole}/`)

/** The failed tests that `FAILURES` doesn't explain. One that failed only with a part is left out. */
function unexplained(failed: readonly string[]): string[] {
  const known = Object.keys(FAILURES)
  return failed.filter((name) => {
    if (known.some((whole) => isPartOf(name, whole))) return false
    return !failed.some((part) => part !== name && isPartOf(part, name))
  })
}

test(
  "Go's own tests of files and rights pass on Waffle",
  async () => {
    const toolchain = await withChangedTests(scratch, Library.Waffle)
    const programs = await Promise.all(
      PACKAGES.map((path) =>
        buildForWaffle(toolchain, ["test", "-c"], {
          cwd: join(sdk.goroot, "src", path),
          output: join(scratch, `${path.replaceAll("/", "-")}.wasm`),
        }),
      ),
    )
    const outputs: string[] = []
    for (const [index, path] of PACKAGES.entries())
      outputs.push(await runGoTests(programs[index]!, path))
    const output = outputs.join("\n")
    const failed = namesOf(output, Verdict.Failed)
    expect(unexplained(failed)).toEqual([])
    expect(failed).toEqual(expect.arrayContaining(Object.keys(FAILURES)))
    const passed = namesOf(output, Verdict.Passed)
    for (const name of [
      "TestChmod",
      "TestFilePermissions",
      "TestMkdirStickyUmask",
      "TestRootChmod",
      "TestRootConsistencyChmod",
    ])
      expect(passed).toContain(name)
  },
  TEST_CAP_MS,
)
