import { defineProgramPackage } from "../../programs/index.js"

export function scriptPackage(script: {
  readonly interpreter: string
  readonly source: () => Promise<string>
}) {
  return defineProgramPackage({
    name: "tool",
    programs: [{ path: "/usr/bin/tool", aliases: ["/bin/tool"], script }],
  })
}
