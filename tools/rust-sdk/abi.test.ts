import { checkNegativeControls, runAbi } from "./abi-controls.ts"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { TEST_CAP_MS, testDeadline } from "./caps.ts"
import { WASI_TARGETS, type WasiTarget } from "../wasi-libc-install.ts"
import { commandBytes, fixture } from "./std.ts"
import { Profile } from "./link.ts"

test.todo("posix_fallocate extends a regular file")
test.todo("memfd_create supports file seals and rejects conflicting execute flags")
test.todo("a writable MAP_SHARED mapping updates a shared file on the threads target")
test.todo("SCM_RIGHTS transfers a pipe descriptor once the Rust bridge supports descriptor passing")

async function buildAbi(directory: string, target: WasiTarget, deadline: AbortSignal) {
  const base = await fixture(directory, target, deadline)
  const request = { ...base, cwd: join(import.meta.dir, "abi"), profile: Profile.Core }
  const optimized = await commandBytes({ ...request, args: base.args.concat("--release") })
  const release = await runAbi(optimized)
  const bytes = await commandBytes(request)
  const debug = await runAbi(bytes)
  await checkNegativeControls(request, bytes, directory)
  const restored = await runAbi(await commandBytes(request))
  const ok = { code: 0, stdout: "SCM_RIGHTS ENOTSUP\nwaffle-libc-abi ok\n", stderr: "" }
  expect({ release, debug, restored }).toEqual({ release: ok, debug: ok, restored: ok })
}

for (const target of WASI_TARGETS) {
  test(
    `Rust libc matches the installed C ABI in release and debug on ${target}`,
    async () => {
      const deadline = testDeadline()
      const scratch = await mkdtemp(join(tmpdir(), "waffle-abi-"))
      try {
        await buildAbi(scratch, target, deadline)
      } finally {
        await rm(scratch, { recursive: true, force: true })
      }
    },
    TEST_CAP_MS,
  )
}
