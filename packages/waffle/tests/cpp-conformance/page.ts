import { ErrnoName } from "../../core/control/errno-name.js"
import { ProcessExitKind } from "../../proc/types.js"
import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import { createThreadRuntime } from "../threads-runtime-host.js"
import { ThreadImageWorkers } from "../threads-runtime-images.js"
import { check, deadline } from "../threads-runtime-regression-controls.js"

type Sources = Map<string, Uint8Array<ArrayBuffer>>
type Runtime = ReturnType<typeof createThreadRuntime>
const decoder = new TextDecoder()
const encoder = new TextEncoder()
const executable = (file: string) => "/bin/" + file

export interface Scenario {
  file: string
  args?: string[]
  stdin?: string
  stdout?: string
  stderr?: string
  uncaught?: boolean
  refused?: boolean
  marker?: boolean
  threads?: number
}

async function source(file: string) {
  const response = await fetch("/" + file)
  check(response.ok, `failed to load ${file}: ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

async function run(
  runtime: Runtime,
  scenario: Scenario,
  images: ThreadImageWorkers,
  cwd: string,
  errors: string[],
) {
  const { file, args = [], stdin = "", stdout = "", stderr = "", threads = 0 } = scenario
  const before = images.threadImages
  const result = await runtime.spawn(executable(file), args, {
    cwd,
    deadlineMs: 30_000,
    stdin: encoder.encode(stdin),
  }).result
  const exit = result.exit
  const out = decoder.decode(result.stdout.bytes)
  const err = decoder.decode(result.stderr.bytes)
  const diagnostic = JSON.stringify({ file, args, exit, out, err, stop: result.stopRequested })
  check(!result.stopRequested && !result.stdout.truncated && !result.stderr.truncated, diagnostic)
  check(images.threadImages - before === threads, diagnostic)
  for (const worker of images.images) check(images.stopped.has(worker), `live image: ${diagnostic}`)
  if (scenario.refused) {
    check(
      exit?.kind === ProcessExitKind.START_FAILED && exit.error === ErrnoName.ENOEXEC,
      diagnostic,
    )
    check(errors.length === 1 && errors[0]!.includes("legacy EH"), diagnostic + errors.join("\n"))
    errors.pop()
    return
  }
  check(
    exit?.kind === ProcessExitKind.EXITED && exit.code === (scenario.uncaught ? 1 : 0),
    diagnostic,
  )
  check(out === stdout && err === stderr, diagnostic)
  if (scenario.marker) {
    const marker = await runtime.filesystem.readFile(cwd + "/after")
    check(decoder.decode(marker) === "seed finished", "missing static destructor output")
  }
}

export async function execute(cases: Scenario[], local?: Sources) {
  const errors: string[] = []
  const images = new ThreadImageWorkers()
  const runtime = createThreadRuntime(local !== undefined, errors)
  const restore = images.install()
  try {
    const files = new Set(cases.map((row) => row.file))
    const programs = Array.from(files, (file) => ({
      path: executable(file),
      source: async () => local?.get(file) ?? source(file),
    }))
    await installPrograms(runtime, [defineProgramPackage({ name: "cpp-conformance", programs })])
    for (const [index, scenario] of cases.entries()) {
      const cwd = "/case-" + index
      await runtime.filesystem.mkdirp(cwd)
      await runtime.filesystem.writeFile(cwd + "/input", "seed")
      await runtime.filesystem.writeFile(cwd + "/input.yaml", "answer:    42\n")
      await run(runtime, scenario, images, cwd, errors)
      check(!errors.length, errors.join("\n"))
    }
  } finally {
    restore()
    await deadline(runtime.dispose(), "C++ runtime disposal hung")
  }
  check(
    images.created.every((worker) => images.stopped.has(worker) || images.closed.has(worker)),
    "Worker survived disposal",
  )
  check(!errors.length, errors.join("\n"))
  return cases.length
}
