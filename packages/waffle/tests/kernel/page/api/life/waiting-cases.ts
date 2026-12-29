/**
 * Workers that are ended while they compute and messages wait in them. WebKit goes on with the messages of the same turn then, and can
 * crash the whole page over them.
 */
import type { Runtime } from "../../../../../runtime.ts"
import { addScripts } from "../adapters/cases.ts"
import { ENV, type PageCase } from "../case.ts"
import { sh } from "./in-page.ts"

const JS = "/usr/bin/js"
const TIMES = 3
/** These have the line that prevents it. The Workers for programs with JavaScript read every global, see `kernel/lane/realm.ts`. */
const PROTECTED = ["/worker.js", "/lane-worker.js", "/display-worker.js"]
const COMPUTES = "computes"
/** Computes for ever after the first of three messages that come in one turn. The work has to follow an `await`. */
const computing = (say: string): string => `
  const { port1, port2 } = new MessageChannel()
  port1.onmessage = async () => {
    await undefined
    ${say}("${COMPUTES}")
    for (;;);
  }
  for (let i = 0; i < 3; i++) port2.postMessage(i)`

/** Ends a Worker that has loaded this file of the runtime. */
async function endOne(path: string): Promise<void> {
  const text = `import "${new URL(path, location.href).href}"\n${computing("postMessage")}`
  const url = URL.createObjectURL(new Blob([text], { type: "text/javascript" }))
  const worker = new Worker(url, { type: "module" })
  await new Promise<void>((resolve, reject) => {
    worker.addEventListener("message", ({ data }) => data === COMPUTES && resolve())
    worker.addEventListener("error", ({ message }) => reject(new Error(`${path}: ${message}`)))
  })
  worker.terminate()
  URL.revokeObjectURL(url)
}
async function killOne(runtime: Runtime, script: string): Promise<void> {
  const says = Promise.withResolvers<void>()
  const onChunk = (): undefined => void says.resolve()
  const command = runtime.spawn(JS, ["-e", script], { env: ENV, stdout: { onChunk } })
  await Promise.race([says.promise, command.result])
  await command.kill()
}

const killCase: PageCase = {
  name: "a page lives on when it kills programs that compute while messages wait in them",
  right: "lives\n",
  async got(place) {
    const { runtime } = place
    await addScripts(place, JS)
    const script = `${computing("os.write")}\nreturn new Promise(() => {})`
    for (let i = 0; i < TIMES; i++) await killOne(runtime, script)
    return sh(runtime, "echo lives")
  },
}
const endCase = (path: string): PageCase => ({
  name: `a page lives on when it ends a Worker with ${path} that computes while messages wait in it`,
  right: "lives\n",
  async got({ runtime }) {
    for (let i = 0; i < TIMES; i++) await endOne(path)
    return sh(runtime, "echo lives")
  },
})
export const waitingCases: readonly PageCase[] = [killCase].concat(PROTECTED.map(endCase))
