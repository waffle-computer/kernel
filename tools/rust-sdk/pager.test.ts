import { test } from "bun:test"
import { TEST_CAP_MS } from "./caps.ts"
import { checkPorts } from "./port-project.ts"

test(
  "the published pager forks, passes a putenv variable and pages to a terminal",
  () =>
    checkPorts({
      directory: "pager",
      ports: ["errno@0.2.8"],
      host: "live: one line\n",
      guest: "live: one line\n",
    }),
  TEST_CAP_MS,
)
