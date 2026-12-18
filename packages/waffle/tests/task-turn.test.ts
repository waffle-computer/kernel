import { expect, setDefaultTimeout, test } from "bun:test"
import { waitTaskTurn, yieldTask } from "../proc/supervisor/task-turn.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

test("yieldTask resumes waiters in order after pending microtasks", async () => {
  const order: string[] = []
  const first = yieldTask().then(() => order.push("first"))
  const second = yieldTask().then(() => order.push("second"))
  void Promise.resolve().then(() => order.push("microtask"))
  await Promise.all([first, second])
  expect(order).toEqual(["microtask", "first", "second"])
})

test("a pending yield keeps Node alive and an idle one does not", async () => {
  const module = new URL("../proc/supervisor/task-turn.ts", import.meta.url).href
  const child = Bun.spawn(
    [
      "node",
      "--input-type=module",
      "-e",
      `const { yieldTask } = await import(${JSON.stringify(module)});
       for (let index = 0; index < 3; index++) await yieldTask();
       console.log("done");`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect({ code, stdout: stdout.trim(), stderr }).toEqual({ code: 0, stdout: "done", stderr: "" })
})

test("yieldTask lets a timer due now run between yields", async () => {
  let fired = false
  setTimeout(() => {
    fired = true
  }, 0)
  for (let index = 0; index < 10_000 && !fired; index++) await yieldTask()
  expect(fired).toBe(true)
})

test("waitTaskTurn lets a timer run even when every wait has already settled", async () => {
  let fired = false
  setTimeout(() => {
    fired = true
  }, 0)
  for (let pass = 0; pass < 10_000 && !fired; pass++)
    await waitTaskTurn({ async: false, value: "not-equal" })
  expect(fired).toBe(true)
})

test("a loop that yields after each slow pass lets other tasks through", async () => {
  const PASSES = 100
  let timers = 0
  let messages = 0
  const channel = new MessageChannel()
  channel.port1.onmessage = () => messages++
  const timer = setInterval(() => timers++, 0)
  for (let pass = 0; pass < PASSES; pass++) {
    channel.port2.postMessage(null)
    const until = performance.now() + 1
    while (performance.now() < until);
    await yieldTask()
  }
  const seen = { timers, messages }
  clearInterval(timer)
  channel.port1.close()
  expect(seen.timers).toBeGreaterThan(PASSES / 4)
  expect(seen.messages).toBeGreaterThan(PASSES / 4)
})
