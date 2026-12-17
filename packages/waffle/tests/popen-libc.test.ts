import { afterEach, describe, expect, test } from "bun:test"
import { ProcessExitKind } from "../proc/types.ts"
import { defineProgramPackage, installPrograms } from "../programs/index.ts"
import { createRuntime } from "../runtime.ts"
import { useGlobalWorkerRestore } from "./helpers/test-worker.ts"
import {
  compilePopenFixture,
  expectedPopenOutput,
  POPEN_FIXTURE,
  POPEN_PROGRAM,
  POPEN_SHELL,
  POPEN_TARGETS,
} from "./popen-libc-build.ts"

useGlobalWorkerRestore(afterEach)

const CAN_COMPILE_LIBC = Boolean(process.env.WASI_SDK_PATH)
const DECODER = new TextDecoder()
/** A hang cap: a child that inherited another popen pipe would never see end of input. */
const RUN_DEADLINE_MS = 60_000

async function verifyPopen(target: (typeof POPEN_TARGETS)[number]): Promise<void> {
  const bytes = await compilePopenFixture(target)
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
    },
  })
  try {
    const source = async () => bytes
    await installPrograms(runtime, [
      defineProgramPackage({
        name: POPEN_FIXTURE,
        programs: [
          { path: POPEN_PROGRAM, source },
          { path: POPEN_SHELL, source },
        ],
      }),
    ])
    const result = await runtime.run(POPEN_PROGRAM, [], { deadlineMs: RUN_DEADLINE_MS })
    expect(DECODER.decode(result.stderr.bytes)).toBe("")
    expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
    expect(DECODER.decode(result.stdout.bytes)).toBe(expectedPopenOutput())
  } finally {
    await runtime.dispose()
  }
}

describe.skipIf(!CAN_COMPILE_LIBC)("popen and pclose match native Linux", () => {
  for (const target of POPEN_TARGETS) {
    test(`popen and pclose on ${target}`, () => verifyPopen(target), 120_000)
  }
})
