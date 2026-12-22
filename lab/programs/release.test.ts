/** What unmodified programs of the release need from the kernel, one test for each thing that was missing. */
import { expect, test } from "bun:test"
import { boot } from "../combined/check.ts"
import { ENV, sh } from "../combined/driver.ts"
import { newStat, ROOT_INO } from "../files/src/store.ts"

async function run(shell: string, script: string): Promise<{ out: string; err: string; status: number }> {
  const host = await boot()
  const { out, err, status } = await sh(host, script, { argv: [`/usr/bin/${shell}`, "-c", script], env: ENV })
  expect(host.kernel.audit()).toEqual([])
  return { out, err, status }
}
const same = (name: string, shell: string, script: string, out: string): void =>
  test(name, async () => expect(await run(shell, script)).toEqual({ out, err: "", status: 0 }))

same("bash gets its directory, which it asks for with no room first", "bash", "mkdir -p a/b; cd a/b; echo $PWD $(pwd -P)", "/work/a/b /work/a/b\n")
same("exec and posix_spawn with JSON", "dash", "echo 'é \\ \"' >f; dash -c 'cat f'; printf 'b\\na\\n' | sort", "é \\ \"\na\nb\n")
same("a job with only the descriptors that its parent names", "dash", "echo x | env A=1 sh -c 'cat; echo $A'; env sh -c 'exit 5'; echo $?", "x\n1\n5\n")
same("a job gets its input from somewhere else", "dash", "seq 1 3 | xargs -n 2 sh -c 'cat; echo $0 $1'", "1 2\n3\n")
same("a descriptor by its name", "bash", "cat <(echo a) <(echo b); echo c | cat /dev/stdin; exec 5<<<d; cat </dev/fd/5; cat /dev/fd/9 2>/dev/null || echo none", "a\nb\nc\nd\nnone\n")
same("times by name, also of a link itself", "dash", "touch a; cp -s a l; touch -d @1000 a; touch -h -d @2000 l; date -r a +%s", "1000\n")
test("output is handed over at once when somebody takes times from it", async () => {
  const host = await boot()
  const written = (): boolean => host.files.stat(ROOT_INO, "/work/f", true, newStat()) === 0
  const seen: [string, boolean][] = []
  const text = new TextDecoder()
  const script = "echo before; echo x >f; echo after"
  await sh(host, script, { env: ENV, atOnce: true, stdout: (bytes) => void seen.push([text.decode(bytes), written()]) })
  expect(seen).toEqual([["before\n", false], ["after\n", true]])
})
