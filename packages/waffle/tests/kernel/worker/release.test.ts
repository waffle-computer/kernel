/** What unmodified programs of the release need from the kernel, one test for each thing that was missing. */
import { expect } from "bun:test"
import { pathToFileURL } from "node:url"
import { loadWafflifyCompanion } from "../../../interrupt/wafflify.ts"
import { companionOf } from "../../../kernel/worker/compile.ts"
import { undone } from "../../../kernel/worker/undo.ts"
import { bootReleased } from "../check.ts"
import { ENV, sh } from "./driver.ts"
import { WAFFLIFY } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { auditKernel } from "../audit/kernel.ts"

async function run(
  shell: string,
  script: string,
): Promise<{ out: string; err: string; status: number }> {
  const host = await bootReleased()
  const { out, err, status } = await sh(host, script, {
    argv: [`/usr/bin/${shell}`, "-c", script],
    env: ENV,
  })
  expect(auditKernel(host.kernel)).toEqual([])
  return { out, err, status }
}
const same = (name: string, shell: string, script: string, out: string): void =>
  testReleased(name, async () =>
    expect(await run(shell, script)).toEqual({ out, err: "", status: 0 }),
  )

same(
  "bash gets its directory, which it asks for with no room first",
  "bash",
  "mkdir -p a/b; cd a/b; echo $PWD $(pwd -P)",
  "/work/a/b /work/a/b\n",
)
same(
  "exec and posix_spawn with JSON",
  "dash",
  "echo 'é \\ \"' >f; dash -c 'cat f'; printf 'b\\na\\n' | sort",
  'é \\ "\na\nb\n',
)
same(
  "a job with only the descriptors that its parent names",
  "dash",
  "echo x | env A=1 sh -c 'cat; echo $A'; env sh -c 'exit 5'; echo $?",
  "x\n1\n5\n",
)
same(
  "a job gets its input from somewhere else",
  "dash",
  "seq 1 3 | xargs -n 2 sh -c 'cat; echo $0 $1'",
  "1 2\n3\n",
)
same(
  "a descriptor by its name",
  "bash",
  "cat <(echo a) <(echo b); echo c | cat /dev/stdin; exec 5<<<d; cat </dev/fd/5; cat /dev/fd/9 2>/dev/null || echo none",
  "a\nb\nc\nd\nnone\n",
)
same(
  "times by name, also of a link itself",
  "dash",
  "touch a; cp -s a l; touch -d @1000 a; touch -h -d @2000 l; date -r a +%s",
  "1000\n",
)
testReleased("output is handed over at once when somebody takes times from it", async () => {
  const host = await bootReleased()
  const { root } = await sceneOf(host)
  const text = new TextDecoder()
  // Both run at once, and each has its own reader.
  const all = ["f", "g"].map(async (file) => {
    const written = (): boolean => root.isThere(`/work/${file}`)
    const seen: [string, boolean][] = []
    await sh(host, `echo before; echo x >${file}; echo after`, {
      env: ENV,
      atOnce: true,
      stdout: (bytes) => void seen.push([text.decode(bytes), written()]),
    })
    return seen
  })
  const right = [
    ["before\n", false],
    ["after\n", true],
  ]
  expect<unknown>(await Promise.all(all)).toEqual([right, right])
  expect(auditKernel(host.kernel)).toEqual([])
})
testReleased(
  "only a fork asks for the module with a program's copies, and one that did not come is asked for again",
  async () => {
    let asked = 0
    const synthesize = await loadWafflifyCompanion(pathToFileURL(WAFFLIFY))
    const host = await bootReleased({
      companion: async ({ bytes }) => {
        if (++asked === 1) throw new Error("not found")
        const copies = companionOf(undone(bytes()!), (from) => synthesize(from).bytes)
        return { module: await WebAssembly.compile(copies), hasAll: true }
      },
    })
    const bash = (script: string) =>
      sh(host, script, { argv: ["/usr/bin/bash", "-c", script], env: ENV })
    expect((await bash("for i in 1 2; do echo $i; done")).out).toBe("1\n2\n")
    expect(asked).toBe(0)
    // Only after `EAGAIN` would bash wait and fork again by itself. With any other error it gives up the whole line.
    const refused = await bash("echo $(echo a); echo b")
    expect(refused.out).toBe("")
    expect(refused.err).toContain("fork: I/O error")
    expect(refused.status).not.toBe(0)
    expect(asked).toBe(1)
    expect((await bash("echo $(echo a) $(echo b)")).out).toBe("a b\n")
    expect(asked).toBeGreaterThan(1)
    const before = asked
    expect((await bash("echo $(echo c)")).out).toBe("c\n")
    expect(asked).toBe(before)
    expect(auditKernel(host.kernel)).toEqual([])
  },
)
