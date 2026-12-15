import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import type { Runtime } from "../runtime.js"
import { createPreview1Runtime } from "./fixtures/preview1-runtime.js"
import {
  S2_GUEST_PATHS,
  verifyEfaultIoStdout,
  verifyEventfdStdout,
  verifyExecZeroImportStdout,
  verifyForkSignalfdStdout,
  verifyScmRightsStdout,
  verifySignalfdStdout,
  verifyTimerfdStdout,
} from "./fixtures/s2-event-fds-check.js"
import { buildS2EventFdsGuests } from "./fixtures/s2-event-fds-guests.js"

let runtime: Runtime | undefined

beforeAll(async () => {
  runtime = createPreview1Runtime()
  const bins = await buildS2EventFdsGuests()
  const entries: readonly [string, Uint8Array][] = [
    [S2_GUEST_PATHS.EVENTFD, bins.eventfd],
    [S2_GUEST_PATHS.TIMERFD, bins.timerfd],
    [S2_GUEST_PATHS.SIGNALFD, bins.signalfd],
    [S2_GUEST_PATHS.EXEC_PARENT, bins.execParent],
    [S2_GUEST_PATHS.EXEC_CHILD, bins.execChild],
    [S2_GUEST_PATHS.FORK_SIGNALFD, bins.forkSignalfd],
    [S2_GUEST_PATHS.SCM_RIGHTS, bins.scmRights],
    [S2_GUEST_PATHS.EFAULT_IO, bins.efaultIo],
  ]
  await runtime.filesystem.mkdirp("/usr/bin")
  for (const [path, source] of entries) {
    runtime.registerProgram(path, { adapter: "preview1", source })
    await runtime.filesystem.writeFile(path, source, { mode: 0o755 })
  }
}, 30_000)

afterAll(async () => {
  await runtime?.dispose()
})

describe("Slice S2: end-to-end multi-Worker runtime tests", () => {
  test("eventfd: dup, poll_oneoff, fd_fdstat_set_flags(FDFLAG_NONBLOCK), EINVAL checks, and EFD_SEMAPHORE", async () => {
    const run = await runtime!.run(S2_GUEST_PATHS.EVENTFD, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    verifyEventfdStdout(run.stdout.bytes)
  }, 20_000)

  test("timerfd: settime, gettime, blocking poll_oneoff, blocking periodic fd_read, and write EINVAL", async () => {
    const run = await runtime!.run(S2_GUEST_PATHS.TIMERFD, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    verifyTimerfdStdout(run.stdout.bytes)
  }, 20_000)

  test("signalfd: poll_oneoff, multi-128B drain, mask update preserving O_NONBLOCK, and EINVAL checks", async () => {
    const run = await runtime!.run(S2_GUEST_PATHS.SIGNALFD, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    verifySignalfdStdout(run.stdout.bytes)
  }, 20_000)

  test("exec successor with ZERO runtime_proc constructor imports reads inherited eventfd, timerfd, and signalfd", async () => {
    const run = await runtime!.run(S2_GUEST_PATHS.EXEC_PARENT, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    verifyExecZeroImportStdout(run.stdout.bytes)
  }, 20_000)

  test("fork child reads child's own signals through inherited signalfd without leaking to parent", async () => {
    const run = await runtime!.run(S2_GUEST_PATHS.FORK_SIGNALFD, [], {
      stdout: { limitBytes: 256 },
    })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    verifyForkSignalfdStdout(run.stdout.bytes)
  }, 20_000)

  test("SCM_RIGHTS transfers eventfd, timerfd, signalfd, and attenuated eventfd across socketpair after sender close", async () => {
    const run = await runtime!.run(S2_GUEST_PATHS.SCM_RIGHTS, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    verifyScmRightsStdout(run.stdout.bytes)
  }, 20_000)

  test("invalid nread/nwritten pointers and iovec spans return EFAULT without consuming or mutating event descriptors", async () => {
    const run = await runtime!.run(S2_GUEST_PATHS.EFAULT_IO, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    verifyEfaultIoStdout(run.stdout.bytes)
  }, 20_000)
})
