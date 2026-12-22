// Fresh realm: no earlier compilation can have resolved the optional store to null.
import assert from "node:assert/strict"
import { createRuntime } from "../../runtime.js"
import { realmAdmittedStore } from "../../interrupt/loader-internal.js"
import { ADMITTED_STORE_LIMITS, CacheStorageAdmittedStore } from "../../interrupt/admitted-store.js"
import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import { admittedOrigin } from "../interrupt-admitted-fixture.js"
import { StuckCacheStorage } from "../interrupt-cache-storage-fixture.js"
import { smallGuest } from "../wafflify-launch-fixture.js"

const storage = new StuckCacheStorage()
realmAdmittedStore(
  () => new CacheStorageAdmittedStore(storage, admittedOrigin, ADMITTED_STORE_LIMITS, () => 1),
)
const messages = ["first\n", "second\n"]
const runtime = createRuntime()
await installPrograms(runtime, [
  defineProgramPackage({
    name: "stuck",
    programs: messages.map((message, index) => ({
      path: `/bin/program-${index}`,
      source: async () => smallGuest(message),
    })),
  }),
])
for (const [index, message] of messages.entries()) {
  const result = await runtime.run(`/bin/program-${index}`)
  assert.deepEqual(result.exit, { kind: "exited", code: 0, status: 0 })
  assert.equal(new TextDecoder().decode(result.stdout.bytes), message)
}
await runtime.dispose()
assert.equal(storage.calls.filter((call) => call === "match").length, 1)
// Only the timers that release the refused writes are left. A closed page takes them with it.
process.exit(0)
