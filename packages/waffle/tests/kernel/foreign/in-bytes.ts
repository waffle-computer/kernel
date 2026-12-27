/** What a script prints, byte by byte. The tests in Bun and the Worker of the test pages share this. */
import { type Launch, type Result, type Runner, sh } from "../../../kernel/worker/driver.ts"

/** So many arguments fit into one call in every engine. */
const AT_ONCE = 8192

/** Like `sh`, but `out` has one letter for each byte. As text, bytes that are none would all look the same. */
export async function shInBytes(
  runner: Runner,
  script: string,
  more: Partial<Launch> = {},
): Promise<Result> {
  let out = ""
  const stdout = (bytes: Uint8Array): void => {
    for (let at = 0; at < bytes.length; at += AT_ONCE)
      out += String.fromCharCode(...bytes.subarray(at, at + AT_ONCE))
  }
  return { ...(await sh(runner, script, { ...more, stdout })), out }
}
