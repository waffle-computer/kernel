import { afterEach, describe, expect, test } from "bun:test"
import { kernelLinkedImports } from "../../../tools/linked-imports.ts"
import { WasmImportModule } from "../memory/wasm-format.ts"
import { ProcessExitKind } from "../proc/types.ts"
import { defineProgramPackage, installPrograms } from "../programs/index.ts"
import { createRuntime } from "../runtime.ts"
import { useGlobalWorkerRestore } from "./helpers/test-worker.ts"
import {
  compileInlineCProbe,
  compileLinuxParityFixture,
  expectedFixtureOutput,
  LINUX_PARITY_FIXTURES,
  LINUX_PARITY_TARGETS,
  NEW_EVENT_RUNTIME_PROC_IMPORTS,
  sortedFunctionImports,
  type LinuxParityFixtureName,
} from "./linux-parity-libc-build.ts"

useGlobalWorkerRestore(afterEach)

/*
 * Every fixture prints the same lines natively on Linux and on Waffle. The differences Waffle
 * keeps are left out of the output, each for the reason given here:
 *
 * | Difference | Linux | Waffle | Why |
 * | --- | --- | --- | --- |
 * | `uname` identity | `Linux`, the host machine | `wasi`, `wasm32` | the program runs on Waffle, not Linux |
 * | echo chunking | a canonical echo may arrive over several reads | one read | the terminal owner answers whole writes |
 * | `fchown` on a path-only descriptor | `EBADF` | `ENOSYS` | file ownership has no owner yet; `chown` is `ENOSYS` everywhere |
 * | `SIGRTMIN` | 34 in glibc | 35, as in musl | musl's threads keep 32 to 34; fixtures print the range, never the number |
 * | further instances of a pending realtime signal | queued in order | merged into the first | Waffle keeps one pending delivery per signal (`docs/host-abi.md`) |
 * | `SI_USER` sender in `siginfo_t` | `kill` and `raise` name the sender | `si_pid` and `si_uid` are 0 | the sender is not yet recorded for `kill` |
 * | `SCHED_BATCH`, `SCHED_IDLE` and `SCHED_RESET_ON_FORK` | granted to any thread | `EPERM` | the host schedules threads, so Waffle cannot apply a policy |
 * | `sched_*` on another live process | its policy | `EPERM` | libc knows only its own process |
 * | `sigqueue` sender's uid in `siginfo_t` | the sender's | 0 | the kernel's record has it, and the pinned libc still looks for it behind the record; the fixture requires it once libc's record has the kernel's size |
 * | `/dev/console` | always present | only on a booted system | `tests/pid1-boot-libc.test.ts` covers its path-only checks |
 * | `getrandom(GRND_RANDOM \| GRND_INSECURE)` | `EINVAL`, or accepted by glibc's vDSO path | `EINVAL` | not printed: native glibc 2.41 and later answers it without the kernel |
 */

const CAN_COMPILE_LIBC = Boolean(process.env.WASI_SDK_PATH)
const DECODER = new TextDecoder()

const MINIMAL_NO_EVENTS_C = [
  "#include <stdio.h>",
  "#include <unistd.h>",
  "int main(void) {",
  '  puts("minimal-ok");',
  "  return getpid() > 0 ? 0 : 1;",
  "}",
  "",
].join("\n")

const EVENTFD_ONLY_C = [
  "#include <sys/eventfd.h>",
  "#include <unistd.h>",
  "int main(void) {",
  "  int fd = eventfd(1, EFD_CLOEXEC | EFD_NONBLOCK);",
  "  if (fd < 0) return 1;",
  "  eventfd_t val = 0;",
  "  int rc = eventfd_read(fd, &val);",
  "  close(fd);",
  "  return rc == 0 && val == 1 ? 0 : 2;",
  "}",
  "",
].join("\n")

const FIXTURE_CASES = LINUX_PARITY_FIXTURES.flatMap((fixtureName) =>
  LINUX_PARITY_TARGETS.map((target) => ({ fixtureName, target })),
)

async function runCompiledFixture(
  fixtureName: LinuxParityFixtureName,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<void> {
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
    },
  })
  try {
    const programPath = `/bin/${fixtureName}`
    await installPrograms(runtime, [
      defineProgramPackage({
        name: fixtureName,
        programs: [{ path: programPath, source: async () => bytes }],
      }),
    ])
    const result = await runtime.run(programPath, [], { deadlineMs: 60_000 })
    expect(DECODER.decode(result.stderr.bytes)).toBe("")
    expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
    expect(DECODER.decode(result.stdout.bytes)).toBe(expectedFixtureOutput(fixtureName))
  } finally {
    await runtime.dispose()
  }
}

async function verifyFixtureCase(
  fixtureName: LinuxParityFixtureName,
  target: (typeof LINUX_PARITY_TARGETS)[number],
): Promise<void> {
  const bytes = await compileLinuxParityFixture(fixtureName, target)
  if (target === "wasm32-wasip1") {
    const expectedImports = kernelLinkedImports.get(fixtureName)
    expect(expectedImports).toBeDefined()
    expect(sortedFunctionImports(bytes)).toEqual(Array.from(expectedImports!))
  }
  await runCompiledFixture(fixtureName, bytes)
}

async function verifyImportHygiene(): Promise<void> {
  const minimalBytes = await compileInlineCProbe(
    "minimal-no-events",
    MINIMAL_NO_EVENTS_C,
    "wasm32-wasip1",
  )
  const minimalImports = sortedFunctionImports(minimalBytes)
  for (const importName of NEW_EVENT_RUNTIME_PROC_IMPORTS) {
    expect(minimalImports).not.toContain(`${WasmImportModule.RuntimeProc}.${importName}`)
  }

  const eventfdOnlyBytes = await compileInlineCProbe(
    "eventfd-only",
    EVENTFD_ONLY_C,
    "wasm32-wasip1",
  )
  const eventfdImports = sortedFunctionImports(eventfdOnlyBytes)
  expect(eventfdImports).toContain(`${WasmImportModule.RuntimeProc}.eventfd`)
  for (const importName of NEW_EVENT_RUNTIME_PROC_IMPORTS) {
    if (importName === "eventfd") continue
    expect(eventfdImports).not.toContain(`${WasmImportModule.RuntimeProc}.${importName}`)
  }

  const fullEventsBytes = await compileLinuxParityFixture("libc-linux-events", "wasm32-wasip1")
  const fullImports = sortedFunctionImports(fullEventsBytes)
  for (const importName of NEW_EVENT_RUNTIME_PROC_IMPORTS) {
    expect(fullImports).toContain(`${WasmImportModule.RuntimeProc}.${importName}`)
  }
}

describe.skipIf(!CAN_COMPILE_LIBC)(
  "Linux-parity compiled C fixtures against native Linux output",
  () => {
    for (const { fixtureName, target } of FIXTURE_CASES) {
      test(
        `${fixtureName} matches native Linux output on ${target}`,
        () => verifyFixtureCase(fixtureName, target),
        120_000,
      )
    }

    test(
      "import hygiene: unused eventfd/timerfd/signalfd/epoll imports are GC'd and selective links stay narrow",
      verifyImportHygiene,
      120_000,
    )
  },
)
