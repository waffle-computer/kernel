import { createRuntime } from "../runtime.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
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

interface S2EventFdsBrowserReport {
  readonly eventfdOk: boolean
  readonly timerfdOk: boolean
  readonly signalfdOk: boolean
  readonly execZeroImportOk: boolean
  readonly forkSignalfdOk: boolean
  readonly scmRightsOk: boolean
  readonly efaultIoOk: boolean
}

interface S2BrowserBinaries {
  readonly eventfd: Uint8Array
  readonly timerfd: Uint8Array
  readonly signalfd: Uint8Array
  readonly execParent: Uint8Array
  readonly execChild: Uint8Array
  readonly forkSignalfd: Uint8Array
  readonly scmRights: Uint8Array
  readonly efaultIo: Uint8Array
}

async function runGuestAndCheck(
  runtime: ReturnType<typeof createRuntime>,
  path: string,
  verify: (bytes: Uint8Array) => void,
): Promise<boolean> {
  const res = await runtime.run(path, [], { deadlineMs: 30_000, stdout: { limitBytes: 256 } })
  if (res.exit?.kind !== "exited" || res.exit.code !== 0) {
    throw new Error(`${path} failed: ${JSON.stringify(res.exit)}`)
  }
  verify(res.stdout.bytes)
  return true
}

/**
 * @browserEntry Exercises Slice S2 eventfd, timerfd, signalfd, unified poll_oneoff,
 * zero-import exec inheritance, and fork signalfd isolation inside real browser Workers.
 */
export async function runS2EventFdsBrowser(
  bins: S2BrowserBinaries,
): Promise<S2EventFdsBrowserReport> {
  const runtime = createRuntime({
    workers: {
      fs: "/fs-worker.js",
      preview1: "/preview1-worker.js",
      notification: "/notification-worker.js",
      processOwner: "/process-owner-worker.js",
    },
    filesystem: { storage: "memory" },
  })
  try {
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "s2-event-fds-browser",
        programs: [
          { path: S2_GUEST_PATHS.EVENTFD, source: async () => bins.eventfd },
          { path: S2_GUEST_PATHS.TIMERFD, source: async () => bins.timerfd },
          { path: S2_GUEST_PATHS.SIGNALFD, source: async () => bins.signalfd },
          { path: S2_GUEST_PATHS.EXEC_PARENT, source: async () => bins.execParent },
          { path: S2_GUEST_PATHS.EXEC_CHILD, source: async () => bins.execChild },
          { path: S2_GUEST_PATHS.FORK_SIGNALFD, source: async () => bins.forkSignalfd },
          { path: S2_GUEST_PATHS.SCM_RIGHTS, source: async () => bins.scmRights },
          { path: S2_GUEST_PATHS.EFAULT_IO, source: async () => bins.efaultIo },
        ],
      }),
    ])
    const eventfdOk = await runGuestAndCheck(runtime, S2_GUEST_PATHS.EVENTFD, verifyEventfdStdout)
    const timerfdOk = await runGuestAndCheck(runtime, S2_GUEST_PATHS.TIMERFD, verifyTimerfdStdout)
    const signalfdOk = await runGuestAndCheck(
      runtime,
      S2_GUEST_PATHS.SIGNALFD,
      verifySignalfdStdout,
    )
    const execZeroImportOk = await runGuestAndCheck(
      runtime,
      S2_GUEST_PATHS.EXEC_PARENT,
      verifyExecZeroImportStdout,
    )
    const forkSignalfdOk = await runGuestAndCheck(
      runtime,
      S2_GUEST_PATHS.FORK_SIGNALFD,
      verifyForkSignalfdStdout,
    )
    const scmRightsOk = await runGuestAndCheck(
      runtime,
      S2_GUEST_PATHS.SCM_RIGHTS,
      verifyScmRightsStdout,
    )
    const efaultIoOk = await runGuestAndCheck(
      runtime,
      S2_GUEST_PATHS.EFAULT_IO,
      verifyEfaultIoStdout,
    )
    return {
      eventfdOk,
      timerfdOk,
      signalfdOk,
      execZeroImportOk,
      forkSignalfdOk,
      scmRightsOk,
      efaultIoOk,
    }
  } finally {
    await runtime.dispose()
  }
}
