import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"

// CI installs the workspace after Astro has built the site. Compile the actual
// text users copy, including the Markdown extracts, against that workspace.
export async function checkExamples(sources: readonly string[]): Promise<void> {
  const root = resolve(import.meta.dir, "../..")
  const runtime = join(root, "packages/waffle")
  const baseFixture = join(import.meta.dir, "base-package-fixture.ts")
  const temp = await mkdtemp(join(runtime, ".examples-"))
  try {
    const files = sources.map((_, index) => join(temp, `example-${index}.ts`))
    for (const [index, file] of files.entries()) await writeFile(file, sources[index]!)
    const config = {
      compilerOptions: {
        target: "ESNext",
        module: "ESNext",
        moduleResolution: "Bundler",
        lib: ["ESNext", "DOM", "DOM.Iterable"],
        types: ["bun", "node"],
        typeRoots: [join(runtime, "node_modules/@types"), join(root, "node_modules/@types")],
        strict: true,
        allowImportingTsExtensions: true,
        resolveJsonModule: true,
        noEmit: true,
        skipLibCheck: true,
        rootDirs: [root, temp],
        paths: {
          "@waffle-os/base": [baseFixture],
        },
      },
      files: files.concat(baseFixture),
      include: [],
    }
    await writeFile(join(temp, "tsconfig.json"), JSON.stringify(config))
    execFileSync(join(runtime, "node_modules/.bin/tsc"), ["-p", temp], {
      cwd: root,
      stdio: "inherit",
      timeout: 120000,
    })
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
