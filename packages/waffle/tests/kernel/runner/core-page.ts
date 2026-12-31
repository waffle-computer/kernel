/** The page in which the suites `contract`, `written` and `costs` try the kernel's core. */
import type { CoreAnswer, CoreRequest } from "../hosts/core-worker.ts"
import { TestPage } from "./page.ts"
import { Site } from "./sites.ts"
import type { TestRun } from "./test-run.ts"

/** The page has one function for everything. */
const GLOBAL = "tryCore"

export async function openCorePage(
  run: TestRun,
): Promise<(request: CoreRequest) => Promise<CoreAnswer>> {
  const page = await TestPage.open(run, Site.Core, { ready: GLOBAL })
  const work = ([global, request]: [string, CoreRequest]) =>
    (globalThis as unknown as Record<string, (request: CoreRequest) => Promise<CoreAnswer>>)[
      global
    ]!(request)
  return (request) =>
    page.evaluate(work as (argument: never) => Promise<CoreAnswer>, [GLOBAL, request])
}
