/** Sites of the kernel's tests have the modules in this folder. */
export const ADAPTERS = "adapters"
/** The one that a program of the tests brings along. The others need none, and get one that adds nothing. */
const OWN: Readonly<Record<string, string>> = {
  jsguest: "scripts",
  "heap-lane": "heap",
}
export const adapterPathOf = (program: string): string =>
  `/${ADAPTERS}/${OWN[program] ?? "nothing"}.js`
