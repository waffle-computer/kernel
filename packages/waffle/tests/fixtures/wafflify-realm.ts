// Fresh realm: no earlier compilation can have resolved the optional store to null.
import assert from "node:assert/strict"
import { createWafflifyTestRuntime } from "../helpers/wafflify-runtime.js"
import { compileInterruptible, realmAdmittedStore } from "../../interrupt/loader-internal.js"
import { sha256Hex } from "../../interrupt/admitted-store.js"
import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import { MemoryAdmittedStore } from "../interrupt-admitted-fixture.js"
import { smallGuest, guestBudget } from "../wafflify-launch-fixture.js"

const store = new MemoryAdmittedStore()
assert.equal(
  realmAdmittedStore(() => store),
  store,
)
assert.equal(
  realmAdmittedStore(() => {
    throw Error("second store factory")
  }),
  store,
)
const message = "shared store\n"
const source = smallGuest(message)
const path = "/bin/shared"
const pkg = defineProgramPackage({
  name: "store",
  programs: [{ path, source: async () => source }],
})
const bucket = await store.bucket()
await store.seed(await sha256Hex(source), source, "0".repeat(64))
async function launch(warm: boolean) {
  const runtime = createWafflifyTestRuntime({ sharedMemory: warm ? guestBudget : undefined })
  try {
    await installPrograms(runtime, [pkg])
    const result = await runtime.run(path)
    assert.deepEqual(result.exit, { kind: "exited", code: 0, status: 0 })
    assert.equal(new TextDecoder().decode(result.stdout.bytes), message)
  } finally {
    await runtime.dispose()
  }
}

await compileInterruptible(source)
await store.stored
await launch(false)
await store.stored
assert.equal(store.puts, 2)
assert.equal((await bucket.keys()).length, 2)
await launch(true)
assert.equal(store.hits, 2) // Damaged TS entry and verified Rust entry.
assert.equal(store.puts, 2)
