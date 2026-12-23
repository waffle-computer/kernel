import { expect, test } from "bun:test"
import { adoptLinkPlan, prepareLinkPlan } from "../link/index.js"

import { source } from "./fixtures/link-initialization.js"

test("both ordered lists survive clone readmission and missing lists fail closed", async () => {
  const input = source()
  const plan = await prepareLinkPlan(input)
  const copy = structuredClone(plan.shared)
  const metadata = Reflect.get(copy, "core")
  const libraries = Reflect.get(copy, "libraries")
  expect(metadata.initializeMemory).toEqual(input.core.initializeMemory)
  expect(metadata.initialize).toEqual(input.core.initialize)
  expect(libraries[0]!.initializeMemory).toEqual(input.libraries[0]!.initializeMemory)
  const restored = adoptLinkPlan(copy)
  expect(restored.shared).toEqual(copy)
  for (const field of ["initializeMemory", "initialize"] as const) {
    const missing = structuredClone(copy)
    Reflect.deleteProperty(Reflect.get(missing, "core"), field)
    expect(() => adoptLinkPlan(missing)).toThrow("metadata array")
  }
})

for (const field of ["initializeMemory", "initialize"] as const) {
  test(`${field} rejects non-arrays, non-string names and sparse lists`, async () => {
    for (const value of ["core_initialize_memory", [0], Array(1)]) {
      const input = source()
      Reflect.set(input.core, field, value)
      await expect(prepareLinkPlan(input)).rejects.toThrow(`${field} must list export names`)
    }
  })
}
