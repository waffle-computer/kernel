export const libcVersion = "0.2.191"
const release = libcVersion.split(".").map(Number)

// Cargo metadata normalizes a requirement to a comma-separated conjunction.
// The candidate is always a stable release, so it outranks every prerelease
// with the same three numbers. Partial inequalities compare only supplied parts.
function admits(clause: string) {
  if (clause === "*") return true
  const match = /^(\^|~|>=|<=|>|<|=)?(\d+)(?:\.(\d+|\*))?(?:\.(\d+|\*))?(-[\w.-]+)?$/.exec(clause)
  if (!match) return false
  const [, operator, major, minor, patch, pre] = match
  const wildcard = minor === "*" || patch === "*"
  if ((wildcard && operator) || (minor === "*" && patch) || (pre && (!patch || wildcard)))
    return false
  const parts = [major, minor, patch].filter((value) => value && value !== "*").map(Number)
  if (!parts.every(Number.isSafeInteger)) return false
  const different = parts.findIndex((part, index) => part !== release[index])
  const order = different < 0 ? Number(Boolean(pre)) : release[different] - parts[different]
  if (wildcard) return order === 0
  switch (operator) {
    case "=":
      return order === 0
    case ">":
      return order > 0
    case ">=":
      return order >= 0
    case "<":
      return order < 0
    case "<=":
      return order <= 0
    case "~":
      return order >= 0 && (different < 0 || different >= Math.min(2, parts.length))
    default: {
      const first = parts.findIndex((value) => value !== 0)
      return order >= 0 && (different < 0 || (first >= 0 && different > first))
    }
  }
}

export function acceptsLibc(requirement: string) {
  return requirement.split(",").every((part) => admits(part.trim()))
}
