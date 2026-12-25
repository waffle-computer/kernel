import type { Runtime } from "../../packages/waffle/index.ts"
import { withCommand } from "./command.ts"
import { checkNegativeControls } from "./abi-controls.ts"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { TEST_CAP_MS, testDeadline } from "./caps.ts"
import { WASI_TARGETS, WASI_THREADS_TARGET, type WasiTarget } from "../wasi-libc-install.ts"
import { commandBytes, fixture } from "./std.ts"
import { Profile } from "./link.ts"

const command = "/bin/abi"

async function checkAbi(bytes: Uint8Array<ArrayBuffer>) {
  const exercise = async (runtime: Runtime): Promise<void> => {
    const result = await runtime.run(command, [], { cwd: "/work", deadlineMs: 60_000 })
    expect(new TextDecoder().decode(result.stderr.bytes)).toBe("")
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(new TextDecoder().decode(result.stdout.bytes)).toBe("waffle-libc-abi ok\n")
  }
  await withCommand(command, bytes, exercise, "posix_fallocate")
}

async function buildAbi(directory: string, target: WasiTarget, deadline: AbortSignal) {
  const base = await fixture(directory, target, deadline)
  const request = { ...base, cwd: join(import.meta.dir, "abi"), profile: Profile.Core }
  await checkAbi(await commandBytes({ ...request, args: base.args.concat("--release") }))
  const bytes = await commandBytes(request)
  await checkAbi(bytes)
  if (target === WASI_THREADS_TARGET) return
  await checkNegativeControls(request, bytes, directory)
  await checkAbi(await commandBytes(request))
}

test(
  "Rust libc matches the installed C ABI on private and threaded Workers",
  async () => {
    const deadline = testDeadline()
    const scratch = await mkdtemp(join(tmpdir(), "waffle-abi-"))
    try {
      for (const target of WASI_TARGETS) await buildAbi(scratch, target, deadline)
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)
