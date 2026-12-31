import { DiskCheck } from "../disk/checks.ts"
import { SWEEP, testLists } from "../disk/lists-tests.ts"

testLists("rust", [
  {
    program: SWEEP,
    args: ["--event", "broken", "disk-stays-broken"],
    fault: "unwritten-page-counts-as-saved",
    says: `${DiskCheck.STATE}: a mount shows no state that ever was`,
  },
])
