import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import type { Runtime } from "../runtime.js"
import { createPreview1Runtime } from "./fixtures/preview1-runtime.js"
import {
  S3_GUEST_PATHS,
  verifyS3EfaultOneshotStdout,
  verifyS3EpollCoreStdout,
  verifyS3ExecEpollOnlyStdout,
  verifyS3PipeInheritStdout,
  verifyS3PollrdhupStdout,
  verifyS3ScmRightsStdout,
  verifyS3SignalfdForkStdout,
} from "./fixtures/s3-epoll-check.js"
import { buildS3EpollGuests } from "./fixtures/s3-epoll-guests.js"

let runtime: Runtime | undefined

beforeAll(async () => {
  runtime = createPreview1Runtime()
  const bins = await buildS3EpollGuests()
  const entries: readonly [string, Uint8Array][] = [
    [S3_GUEST_PATHS.POLLRDHUP, bins.pollrdhup],
    [S3_GUEST_PATHS.EPOLL_CORE, bins.epollCore],
    [S3_GUEST_PATHS.EXEC_PARENT, bins.execParent],
    [S3_GUEST_PATHS.EXEC_CHILD, bins.execChild],
    [S3_GUEST_PATHS.EXEC_TRIGGER, bins.execTrigger],
    [S3_GUEST_PATHS.SCM_RIGHTS, bins.scmRights],
    [S3_GUEST_PATHS.SIGNALFD_FORK, bins.signalfdFork],
    [S3_GUEST_PATHS.EFAULT_ONESHOT, bins.efaultOneshot],
    [S3_GUEST_PATHS.PIPE_INHERIT_PARENT, bins.pipeInheritParent],
    [S3_GUEST_PATHS.PIPE_INHERIT_CHILD, bins.pipeInheritChild],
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

describe("Slice S3: end-to-end multi-Worker runtime tests", () => {
  test("POLLRDHUP: poll_oneoff(FD_RDHUP + FD_READ reuse), unread bytes before FIN, datagram false, local SHUT_RD", async () => {
    const run = await runtime!.run(S3_GUEST_PATHS.POLLRDHUP, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    verifyS3PollrdhupStdout(run.stdout.bytes)
  }, 20_000)

  test("epoll core: validation order, 5-level nesting & ELOOP, EFD_SEMAPHORE ET, LT+ET fairness, large maxevents, /proc label", async () => {
    const run = await runtime!.run(S3_GUEST_PATHS.EPOLL_CORE, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    verifyS3EpollCoreStdout(run.stdout.bytes)
  }, 20_000)

  test("epoll-only exec receiver (ZERO runtime_net imports) wakes on local SHUT_RD, foreign pipe close, and TTY input", async () => {
    const run = await runtime!.run(S3_GUEST_PATHS.EXEC_PARENT, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    verifyS3ExecEpollOnlyStdout(run.stdout.bytes)
  }, 20_000)

  test("SCM_RIGHTS transfers epfd after sender close and non-consuming poll(epfd) preserves EPOLLET", async () => {
    const run = await runtime!.run(S3_GUEST_PATHS.SCM_RIGHTS, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    verifyS3ScmRightsStdout(run.stdout.bytes)
  }, 20_000)

  test("signalfd in epoll: fork child pending signal never fires parent watch; unrelated SIGUSR2 never advances SIGUSR1 child edge", async () => {
    const run = await runtime!.run(S3_GUEST_PATHS.SIGNALFD_FORK, [], {
      stdout: { limitBytes: 256 },
    })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    verifyS3SignalfdForkStdout(run.stdout.bytes)
  }, 20_000)

  test("epoll_pwait EFAULT on short eventsPtr (65520, maxevents=2) preserves both ready EPOLLONESHOT eventfds", async () => {
    const run = await runtime!.run(S3_GUEST_PATHS.EFAULT_ONESHOT, [], {
      stdout: { limitBytes: 256 },
    })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    verifyS3EfaultOneshotStdout(run.stdout.bytes)
  }, 20_000)

  test("pipe inheritance across spawn and fork with epoll: child ADD + exit keeps shared pipe OFD and wake live; pipe-full EPOLLOUT backpressure", async () => {
    const run = await runtime!.run(S3_GUEST_PATHS.PIPE_INHERIT_PARENT, [], {
      stdout: { limitBytes: 256 },
    })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    verifyS3PipeInheritStdout(run.stdout.bytes)
  }, 20_000)
})
