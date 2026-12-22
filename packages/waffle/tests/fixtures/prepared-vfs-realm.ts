import assert from "node:assert/strict"
import { InterruptProfile } from "../../core/interrupt-profile.js"
import { realmAdmittedStore } from "../../interrupt/loader-internal.js"
import { loadWafflify } from "../../interrupt/wafflify-prepare.js"
import { createRuntime } from "../../runtime.js"
import { createWafflifyTestRuntime } from "../helpers/wafflify-runtime.js"
import { MemoryAdmittedStore } from "../interrupt-admitted-fixture.js"
import { guestBudget, smallGuest } from "../wafflify-launch-fixture.js"

const store = process.argv[2] === "empty" ? new MemoryAdmittedStore() : null
assert.equal(
  realmAdmittedStore(() => store),
  store,
)
const prepare = await loadWafflify()
const { bytes, receipt } = prepare(smallGuest("verified\n"), InterruptProfile.Ordinary)
for (const construct of [createRuntime, createWafflifyTestRuntime]) {
  const runtime = construct({ sharedMemory: guestBudget, preparedReceipts: [receipt] })
  try {
    const path = "/executable"
    await runtime.filesystem.writeFile(path, bytes, { mode: 0o755 })
    performance.clearMeasures()
    const result = await runtime.run(path)
    assert.equal(new TextDecoder().decode(result.stdout.bytes), "verified\n")
    assert.equal(result.exit?.code, 0)
    assert.equal(performance.getEntriesByName("waffle:program:digest").length, 1)
    assert.equal(performance.getEntriesByName("waffle:program:admit").length, 0)
    assert.equal(store?.opens ?? 0, 0)
    assert.equal(store?.puts ?? 0, 0)
  } finally {
    await runtime.dispose()
  }
}
