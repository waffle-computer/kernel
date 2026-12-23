import { expect, test } from "bun:test"
import type { RuntimeOptions } from "../runtime.js"
import type { SharedMemoryDeclaration, SharedMemorySnapshot } from "../memory/index.js"

test("explicit input types accept issued application declarations only", () => {
  // Type control, checked by tsc: default provenance is never an explicit declaration.
  const inputs = (
    snapshot: SharedMemorySnapshot,
    declared: SharedMemoryDeclaration,
  ): readonly RuntimeOptions[] => [
    // @ts-expect-error A snapshot platform may carry default provenance.
    { sharedMemory: snapshot.platform },
    // @ts-expect-error Null is not omission.
    { sharedMemory: null },
    // @ts-expect-error An unissued literal is not a declaration.
    { sharedMemory: { kind: "unbounded", source: "default" } },
    { sharedMemory: declared },
    { sharedMemory: undefined },
    {},
  ]
  expect(inputs).toBeFunction()
})
