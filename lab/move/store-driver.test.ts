/** Main's cases for every filesystem driver, on the new file store. */
import { describeDriverConformance, RevisionModel } from "../../packages/waffle/tests/support/driver-conformance.js"
import { TmpfsDriver } from "./store-driver.ts"

describeDriverConformance({
  name: "the new file store",
  capabilities: { revisions: RevisionModel.FROZEN },
  open: async () => ({ driver: new TmpfsDriver({ rootMode: 0o755 }) }),
})
