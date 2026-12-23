/** The page and the Worker as one file each. */
import { copyCore } from "../../../../packages/waffle/tests/kernel/built-core.ts"

const HERE = import.meta.dir
export async function buildInto(out: string, target: "browser" | "bun" = "browser", names: readonly string[] = ["page", "worker"]): Promise<void> {
  const built = await Bun.build({ entrypoints: names.map((name) => `${HERE}/${name}.ts`), outdir: out, naming: "[name].[ext]", target, format: "esm" })
  if (!built.success) throw new Error(built.logs.join("\n"))
  if (target === "browser") await copyCore(`${out}/core`)
}
