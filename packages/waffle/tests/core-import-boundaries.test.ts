import { expect, test } from "bun:test"

import * as Intrinsics from "../proc/intrinsics.ts"
import * as CoreIntrinsics from "../proc/intrinsics/core.ts"
import * as HostIntrinsics from "../proc/intrinsics/host.ts"

test("intrinsic barrel reexports the original capture and helper identities", () => {
  const leaves = new Map<string, unknown>(Object.entries({ ...CoreIntrinsics, ...HostIntrinsics }))
  const exported: [string, unknown][] = Object.entries(Intrinsics)
  expect(exported.length).toBeGreaterThan(0)
  for (const [name, value] of exported) expect(value, name).toBe(leaves.get(name))
})
