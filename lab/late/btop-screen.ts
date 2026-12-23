/**
 * Draws what `btop.ts` noted: the screen as a person had it at the end of each step.
 * Usage: bun btop-screen.ts OUT.json [STEP]... `LAB_XTERM` is a folder with `@xterm/headless`.
 */
interface Line { translateToString(trim: boolean): string }
interface Terminal {
  readonly rows: number
  readonly buffer: { readonly active: { readonly baseY: number; getLine(row: number): Line | undefined } }
  write(text: string, done: () => void): void
  resize(columns: number, rows: number): void
}
interface Noted {
  readonly engine: string
  readonly version: string
  readonly system: string
  readonly ended: unknown
  readonly text: string
  readonly steps: readonly { readonly name: string; readonly from: number; readonly size?: readonly [rows: number, columns: number] }[]
}
const HEADLESS = `${process.env.LAB_XTERM ?? "/work/cache/bun/cache/@xterm/headless@6.0.0@@@1"}/lib-headless/xterm-headless.js`
const { default: xterm } = await import(HEADLESS)
const terminal: Terminal = new xterm.Terminal({ rows: 24, cols: 80, allowProposedApi: true })

const [path, ...wanted] = process.argv.slice(2) as [string, ...string[]]
const { engine, version, system, ended, text, steps } = (await Bun.file(path).json()) as Noted
console.log(engine, version, system, "ended", JSON.stringify(ended))
for (const [index, { name, from, size }] of steps.entries()) {
  if (size) terminal.resize(size[1], size[0])
  await new Promise<void>((resolve) => terminal.write(text.slice(from, steps[index + 1]?.from), resolve))
  if (wanted.length > 0 && !wanted.includes(name)) continue
  const { active } = terminal.buffer
  console.log(`\n--- ${name}`)
  for (let row = 0; row < terminal.rows; row++) console.log(active.getLine(active.baseY + row)?.translateToString(true) ?? "")
}
export {}
