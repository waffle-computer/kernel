import { createRuntime } from "../runtime.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import {
  S3_GUEST_PATHS,
  verifyS3EpollCoreStdout,
  verifyS3ExecEpollOnlyStdout,
  verifyS3PollrdhupStdout,
  verifyS3ScmRightsStdout,
  verifyS3SignalfdForkStdout,
} from "./fixtures/s3-epoll-check.js"

const S3_BROWSER_CHECKS = [
  { key: "pollrdhupOk", path: S3_GUEST_PATHS.POLLRDHUP, verify: verifyS3PollrdhupStdout },
  { key: "epollCoreOk", path: S3_GUEST_PATHS.EPOLL_CORE, verify: verifyS3EpollCoreStdout },
  { key: "execEpollOnlyOk", path: S3_GUEST_PATHS.EXEC_PARENT, verify: verifyS3ExecEpollOnlyStdout },
  { key: "scmRightsOk", path: S3_GUEST_PATHS.SCM_RIGHTS, verify: verifyS3ScmRightsStdout },
  { key: "signalfdForkOk", path: S3_GUEST_PATHS.SIGNALFD_FORK, verify: verifyS3SignalfdForkStdout },
] as const

const S3_PROGRAM_INSTALL_MAP: readonly (readonly [string, string])[] = [
  ["pollrdhup", S3_GUEST_PATHS.POLLRDHUP],
  ["epollCore", S3_GUEST_PATHS.EPOLL_CORE],
  ["execParent", S3_GUEST_PATHS.EXEC_PARENT],
  ["execChild", S3_GUEST_PATHS.EXEC_CHILD],
  ["execTrigger", S3_GUEST_PATHS.EXEC_TRIGGER],
  ["scmRights", S3_GUEST_PATHS.SCM_RIGHTS],
  ["signalfdFork", S3_GUEST_PATHS.SIGNALFD_FORK],
]

/**
 * @browserEntry Exercises Slice S3 POLLRDHUP, epoll validation/nesting/ET/fairness, epoll-only
 * exec receiver (zero runtime_net imports), SCM_RIGHTS epfd transfer, and signalfd-in-epoll fork
 * isolation inside real browser Workers.
 */
export async function runS3EpollBrowser(
  binaries: Readonly<Record<string, Uint8Array>>,
): Promise<Record<string, boolean>> {
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: "/fs-worker.js",
      notification: "/notification-worker.js",
      preview1: "/preview1-worker.js",
      processOwner: "/process-owner-worker.js",
    },
  })
  try {
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "s3-epoll-browser",
        programs: S3_PROGRAM_INSTALL_MAP.map(([binKey, path]) => ({
          path,
          source: async () => {
            const bytes = binaries[binKey]
            if (!bytes) throw new Error(`Missing S3 browser binary ${binKey}`)
            return bytes
          },
        })),
      }),
    ])
    const report: Record<string, boolean> = {}
    for (const check of S3_BROWSER_CHECKS) {
      const outcome = await runtime.run(check.path, [], {
        deadlineMs: 30_000,
        stdout: { limitBytes: 256 },
      })
      if (outcome.exit?.kind !== "exited" || outcome.exit.code !== 0) {
        throw new Error(`${check.path} failed: ${JSON.stringify(outcome.exit)}`)
      }
      check.verify(outcome.stdout.bytes)
      report[check.key] = true
    }
    return report
  } finally {
    await runtime.dispose()
  }
}
