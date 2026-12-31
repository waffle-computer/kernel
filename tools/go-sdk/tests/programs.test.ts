import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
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

const RUN_CAP_MS = 300_000
const TEST_CAP_MS = 900_000
const OUTPUT_LIMIT = 16 * 1024 * 1024
const RIGHTS = join(import.meta.dir, "rights")
const RECORDED = readFileSync(join(RIGHTS, "linux.txt"), "utf8")
const scratch = mkdtempSync(join(tmpdir(), "waffle-go-programs-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const decoder = new TextDecoder()

async function rightsOnWaffle(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  let output = ""
  await withCommand("/usr/bin/rights", bytes, async (runtime) => {
    const { exit, stdout, stderr } = await runtime.run("/usr/bin/rights", ["/tmp"], {
      deadlineMs: RUN_CAP_MS,
    })
    expect(decoder.decode(stderr.bytes)).toBe("")
    expect(exit).toMatchObject({ kind: "exited", code: 0 })
    output = decoder.decode(stdout.bytes)
  })
  return output
}

async function rightsOnLinux(): Promise<string> {
  const program = join(scratch, "rights")
  const folder = join(scratch, "rights-folder")
  mkdirSync(folder)
  await buildForThisComputer(RIGHTS, program)
  const { exitCode, stdout } = await startOwned(
    ["sh", "-c", 'umask 022; exec "$@"', "sh", program, folder],
    {
      cwd: scratch,
      env: process.env,
      timeoutMs: RUN_CAP_MS,
      output: "pipe",
    },
  ).result
  expect(exitCode).toBe(0)
  return stdout
}

test(
  "a Go program sees and changes rights as on Linux, and only with the overlay",
  async () => {
    const [withOverlay, without] = await Promise.all([
      buildForWaffle(sdk, ["build"], { cwd: RIGHTS, output: join(scratch, "rights.wasm") }),
      buildForWaffle(plainGo(scratch), ["build"], {
        cwd: RIGHTS,
        output: join(scratch, "plain.wasm"),
      }),
    ])
    expect(await rightsOnWaffle(withOverlay)).toBe(RECORDED)
    expect(await rightsOnWaffle(without)).not.toBe(RECORDED)
  },
  TEST_CAP_MS,
)

test.skipIf(process.platform !== "linux")(
  "the recording is what Linux says",
  async () => expect(await rightsOnLinux()).toBe(RECORDED),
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
  TestSeek: "a file position ends below 4 GiB",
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
    // GOWASIRUNTIME lifts the skips for faults of wasmtime.
    const env = { PWD: cwd, GOROOT: GUEST_GOROOT, GOWASIRUNTIME: "waffle", TMPDIR: "/tmp" }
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
