/** What unmodified programs of the release need from the kernel, one test for each thing that was missing. */
import { expect } from "bun:test"
import { pathToFileURL } from "node:url"
import { loadWafflifyCompanion } from "../../../interrupt/wafflify.ts"
import { companionOf } from "../../../kernel/worker/compile.ts"
import { bootWith, releasedPrograms } from "../check.ts"
import { ENV, sh } from "../../../kernel/worker/driver.ts"
import { RELEASE, WAFFLIFY } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { newStat, ROOT_INO } from "../core.ts"

const bootReleased = async (more?: Parameters<typeof bootWith>[3]): Promise<SuspendHost> =>
  bootWith(await releasedPrograms(RELEASE), (id) => `${RELEASE}/${id}.wasm`, undefined, more)
async function run(
  shell: string,
  script: string,
): Promise<{ out: string; err: string; status: number }> {
  const host = await bootReleased()
  const { out, err, status } = await sh(host, script, {
    argv: [`/usr/bin/${shell}`, "-c", script],
    env: ENV,
  })
  expect(host.kernel.audit()).toEqual([])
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
  const written = (): boolean => host.files.stat(ROOT_INO, "/work/f", true, newStat()) === 0
  const seen: [string, boolean][] = []
  const text = new TextDecoder()
  const script = "echo before; echo x >f; echo after"
  await sh(host, script, {
    env: ENV,
    atOnce: true,
    stdout: (bytes) => void seen.push([text.decode(bytes), written()]),
  })
  expect(seen).toEqual([
    ["before\n", false],
    ["after\n", true],
  ])
})
testReleased(
  "only a fork asks for the module with a program's copies, and one that did not come is asked for again",
  async () => {
    let asked = 0
    const synthesize = await loadWafflifyCompanion(pathToFileURL(WAFFLIFY))
    const host = await bootReleased({
      companion: async (source) => {
        if (++asked === 1) throw new Error("not found")
        return WebAssembly.compile(companionOf(source, (from) => synthesize(from).bytes))
      },
    })
    const bash = async (script: string): Promise<string> =>
      (await sh(host, script, { argv: ["/usr/bin/bash", "-c", script], env: ENV })).out
    expect(await bash("for i in 1 2; do echo $i; done")).toBe("1\n2\n")
    expect(asked).toBe(0)
    expect(await bash("echo $(echo a); echo b")).toContain("b\n")
    expect(await bash("echo $(echo a) $(echo b)")).toBe("a b\n")
    expect(asked).toBeGreaterThan(1)
    const before = asked
    expect(await bash("echo $(echo c)")).toBe("c\n")
    expect(asked).toBe(before)
    expect(host.kernel.audit()).toEqual([])
  },
)
