/** Runs a program of the build to its end, and fails with what it wrote to stderr. */
export async function ran(
  command: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<void> {
  const child = Bun.spawn(Array.from(command), {
    env: { ...process.env, ...env },
    stdout: "ignore",
    stderr: "pipe",
  })
  const errors = await new Response(child.stderr).text()
  if ((await child.exited) !== 0) throw new Error(`${command.join(" ")}\n${errors}`)
}
