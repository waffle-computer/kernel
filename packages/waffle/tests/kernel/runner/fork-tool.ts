/** The tool that splits the copies which a program needs for `fork`. It is written in Rust, so whoever wants it needs `cargo`. */
import { join } from "node:path"
import { BUILT, LAB } from "./places.ts"

/** Answers where it is. */
export async function buildForkTool(): Promise<string> {
  const target = join(BUILT, "fork-modules")
  const manifest = join(LAB, "programs/fork-modules/Cargo.toml")
  await ran(["cargo", "build", "--release", "--locked", "--manifest-path", manifest], {
    CARGO_TARGET_DIR: target,
  })
  return join(target, "release/fork-modules")
}
export async function ran(
  command: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<void> {
  const child = Bun.spawn(Array.from(command), {
    env: { ...process.env, ...env },
    stdout: "ignore",
    stderr: "pipe",
  })
  const errors = await new Response(child.stderr).text()
  if ((await child.exited) !== 0) throw new Error(`${command.join(" ")}\n${errors}`)
}
