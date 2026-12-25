/** A runtime's end when the disk or a Worker fails, and programs that a page registers. The suite `page-calls` runs them. */
import type { PageCase } from "../../kernel/page/api/case.ts"
import { endCases } from "./end-cases.ts"
import { programCases } from "./program-cases.ts"

export const startCases: readonly PageCase[] = endCases.concat(programCases)
