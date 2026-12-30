import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"
import type { CommandResult } from "../../packages/waffle/index.ts"
import { ProcessExitKind } from "../../packages/waffle/proc/types.ts"
import { RrType } from "../../packages/waffle/tests/dns-lab.ts"
import { Names } from "../../packages/waffle/tests/kernel/page/api/network/names.ts"
import { DEFAULT_WASI_TARGET } from "../wasi-libc-install.ts"
import { MINUTE_MS, TEST_CAP_MS, testDeadline } from "./caps.ts"
import { withCommand } from "./command.ts"
import { stdFixture } from "./std.ts"

const options = { cwd: "/work", deadlineMs: 2 * MINUTE_MS }
const decoder = new TextDecoder()

function output(result: CommandResult) {
  expect(decoder.decode(result.stderr.bytes)).toBe("")
  expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
  return decoder.decode(result.stdout.bytes)
}

async function checkLookup(bytes: Uint8Array<ArrayBuffer>) {
  const command = "/bin/sockets"
  const host = "both.test"
  const missing = "missing.test"
  const names = new Names({ [host]: { A: ["192.0.2.10"], AAAA: ["2001:db8::10"] } })
  const lookup = { ...options, networkEgress: names.way }
  await withCommand(command, bytes, async (runtime) => {
    expect(output(await runtime.run(command, [host], lookup))).toBe(
      "[2001:db8::10]:80\n192.0.2.10:80\n",
    )
    expect(output(await runtime.run(command, [missing], lookup))).toBe(
      "failed to lookup address information: Name does not resolve\n",
    )
    expect(output(await runtime.run(command, [], options))).toBe("sockets ok\n")
  })
  for (const name of [host, missing]) {
    expect(new Set(names.about(name).map(({ type }) => type))).toEqual(
      new Set([RrType.A, RrType.AAAA]),
    )
  }
}

async function checkSpawn(bytes: Uint8Array<ArrayBuffer>) {
  const command = "/bin/test-command"
  const results: string[] = []
  await withCommand(command, bytes, async (runtime) => {
    await runtime.filesystem.mkdirp("/work/child")
    const parent = await runtime.run(command, [], { ...options, env: { PATH: "/bin" } })
    results.push(output(parent))
    await runtime.filesystem.writeFile("/work/child/tool", bytes, { mode: 0o755 })
    const search = await runtime.run(command, ["search"], { ...options, env: { PATH: "/missing" } })
    results.push(output(search))
  })
  expect(results).toEqual(["process ok\n", "search ok\n"])
}

test(
  "private Rust commands resolve DNS through libc and apply spawn actions and attributes",
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), "waffle-names-"))
    try {
      const build = await stdFixture(scratch, DEFAULT_WASI_TARGET, testDeadline())
      await checkSpawn(await build({ project: "process", bin: "process", profile: "release" }))
      await checkLookup(await build({ project: "unix", bin: "sockets", profile: "release" }))
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)
