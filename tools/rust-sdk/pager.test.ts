import { describe, test } from "bun:test"
import { TEST_CAP_MS } from "./caps.ts"
import { checkPorts } from "./port-project.ts"

describe("the published pager forks, passes a putenv variable and pages to a terminal", () => {
  for (const threads of [false, true]) {
    test(
      threads ? "with shared memory" : "in a private command",
      () =>
        checkPorts({
          directory: "pager",
          ports: ["errno@0.2.8"],
          host: "live: one line\n",
          guest: "live: one line\n",
          threads,
        }),
      TEST_CAP_MS,
    )
  }
})
