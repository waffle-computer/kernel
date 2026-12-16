import { afterEach, describe, expect, test } from "bun:test"
import { kernelLinkedImports } from "../../../tools/linked-imports.ts"
import { WasmImportModule } from "../memory/wasm-format.ts"
import { ProcessExitKind } from "../proc/types.ts"
import { defineProgramPackage, installPrograms } from "../programs/index.ts"
import { createRuntime } from "../runtime.ts"
import { useGlobalWorkerRestore } from "./helpers/test-worker.ts"
import {
  compileInlineCProbe,
  compileLinuxEventsFixture,
  expectedFixtureOutput,
  LINUX_EVENTS_FIXTURES,
  LINUX_EVENTS_TARGETS,
  NEW_EVENT_RUNTIME_PROC_IMPORTS,
  sortedFunctionImports,
  type LinuxEventsFixtureName,
} from "./linux-events-libc-build.ts"

useGlobalWorkerRestore(afterEach)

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

const FIXTURE_CASES = LINUX_EVENTS_FIXTURES.flatMap((fixtureName) =>
  LINUX_EVENTS_TARGETS.map((target) => ({ fixtureName, target })),
)

async function runCompiledFixture(
  fixtureName: LinuxEventsFixtureName,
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
  fixtureName: LinuxEventsFixtureName,
  target: (typeof LINUX_EVENTS_TARGETS)[number],
): Promise<void> {
  const bytes = await compileLinuxEventsFixture(fixtureName, target)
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

  const fullEventsBytes = await compileLinuxEventsFixture("libc-linux-events", "wasm32-wasip1")
  const fullImports = sortedFunctionImports(fullEventsBytes)
  for (const importName of NEW_EVENT_RUNTIME_PROC_IMPORTS) {
    expect(fullImports).toContain(`${WasmImportModule.RuntimeProc}.${importName}`)
  }
}

describe.skipIf(!CAN_COMPILE_LIBC)(
  "Linux events and sealed memfd compiled C differential parity",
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
