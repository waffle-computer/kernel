import { coreFrom } from "../../../kernel/core.ts"
import { comparisonAt } from "../../../kernel/worker/task/binding.ts"
import { workerWith } from "../../../kernel/worker/receive.ts"

export const { ops, receive, running, serve } = workerWith((setup) =>
  comparisonAt(setup, coreFrom(setup.options.core)),
)
