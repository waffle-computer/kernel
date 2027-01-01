import { afterAll, expect, test } from "bun:test"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Runtime } from "../../../packages/waffle/index.ts"
import { startOwned } from "../../../packages/waffle/scripts/owned-command.ts"
import { withCommand } from "../../rust-sdk/command.ts"
import { stageProgram, VerificationMode } from "../../program-build-tools.ts"
import { GO_MAXIMUM_PAGES } from "../sdk.ts"
import { buildForThisComputer, buildForWaffle, plainGo, sdk } from "./build.ts"
import { type Ended, NEW_YORK, OWN_ZONE, recordStarts, type Start, ZONE_SOURCE } from "./starts.ts"

const RUN_CAP_MS = 60_000
const TEST_CAP_MS = 900_000
/** Set it to write the recording of Linux again. */
const RECORD = "GO_SDK_RECORD"
const SOURCE = join(import.meta.dir, "start")
const RECORDING = join(SOURCE, "linux.txt")
/** Without a maximum of its own, staging gives a program 256 MiB. */
const MORE_THAN_OTHERS_MIB = 300
const COMMAND = "/usr/bin/start"
const GUEST_FOLDER = "/tmp"
const scratch = mkdtempSync(join(tmpdir(), "waffle-go-starts-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const decoder = new TextDecoder()

async function runOnWaffle(
  runtime: Runtime,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  stdin = "",
): Promise<Ended> {
  const { exit, stdout, stderr } = await runtime.run(COMMAND, args, {
    cwd: GUEST_FOLDER,
    env,
    stdin: new TextEncoder().encode(stdin),
    deadlineMs: RUN_CAP_MS,
  })
  return {
    code: exit?.status ?? undefined,
    stdout: decoder.decode(stdout.bytes),
    stderr: decoder.decode(stderr.bytes),
  }
}

async function onWaffle(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return withCommand(COMMAND, bytes, async (runtime) => {
    const own = `${GUEST_FOLDER}/${OWN_ZONE}`
    await runtime.filesystem.mkdirp(dirname(own))
    await runtime.filesystem.writeFile(own, new Uint8Array(readFileSync(ZONE_SOURCE)))
    return recordStarts(
      GUEST_FOLDER,
      ({ args, env }, input) =>
        runOnWaffle(runtime, args(GUEST_FOLDER), env(GUEST_FOLDER), input),
      async (path) => (await runtime.filesystem.readText(path)) ?? "no file",
    )
  })
}

async function onLinux(): Promise<string> {
  const program = join(scratch, "start")
  await buildForThisComputer(SOURCE, program)
  mkdirSync(dirname(join(scratch, OWN_ZONE)), { recursive: true })
  cpSync(ZONE_SOURCE, join(scratch, OWN_ZONE), { dereference: true })
  const run = async ({ args, env }: Start, stdin: string) => {
    const { exitCode, stdout, stderr } = await startOwned([program].concat(args(scratch)), {
      cwd: scratch,
      env: env(scratch),
      timeoutMs: RUN_CAP_MS,
      output: "pipe",
      stdin,
    }).result
    return { code: exitCode ?? undefined, stdout, stderr }
  }
  return recordStarts(scratch, run, async (path) => readFileSync(path, "utf8"))
}

const recorded = (): string => readFileSync(RECORDING, "utf8")

test(
  "a Go program starts with closed descriptors and in time zones as on Linux, and only with the overlay",
  async () => {
    const output = join(scratch, "start.wasm")
    const withOverlay = await buildForWaffle(sdk, ["build"], { cwd: SOURCE, output })
    const without = await buildForWaffle(plainGo(scratch), ["build"], { cwd: SOURCE, output })
    expect(await onWaffle(withOverlay)).toBe(recorded())
    expect(await onWaffle(without)).not.toBe(recorded())
  },
  TEST_CAP_MS,
)

test(
  "without TZ a Go program takes the time zone of /etc/localtime",
  async () => {
    const output = join(scratch, "local.wasm")
    const program = await buildForWaffle(sdk, ["build"], { cwd: SOURCE, output })
    const ofTheRuntime = async (runtime: Runtime) => {
      const inNewYork = await runOnWaffle(runtime, ["time"], { TZ: NEW_YORK })
      const local = await runOnWaffle(runtime, ["time"], {})
      expect(local.stdout).toContain("its name: Local\n")
      expect(local).toEqual({
        ...inNewYork,
        stdout: inNewYork.stdout.replace(`its name: ${NEW_YORK}`, "its name: Local"),
      })
    }
    await withCommand(COMMAND, program, ofTheRuntime, [], { timezone: NEW_YORK })
  },
  TEST_CAP_MS,
)

test(
  "a Go program may use more memory than others",
  async () => {
    const output = join(scratch, "raw.wasm")
    const staged = join(scratch, "staged.wasm")
    await buildForWaffle(sdk, ["build"], { cwd: SOURCE, output })
    stageProgram(output, staged, {
      profile: VerificationMode.Shared,
      privateMaximumPages: GO_MAXIMUM_PAGES,
    })
    const program = new Uint8Array(readFileSync(staged))
    const used = await withCommand(COMMAND, program, (runtime) =>
      runOnWaffle(runtime, ["memory", String(MORE_THAN_OTHERS_MIB)], {}),
    )
    expect(used).toEqual({ code: 0, stdout: `used ${MORE_THAN_OTHERS_MIB} MiB\n`, stderr: "" })
  },
  TEST_CAP_MS,
)

test.skipIf(process.platform !== "linux")(
  "the recording of the starts is what Linux says",
  async () => {
    const output = await onLinux()
    if (process.env[RECORD]) writeFileSync(RECORDING, output)
    expect(output).toBe(recorded())
  },
  TEST_CAP_MS,
)
