// Import this first in a Worker entry: it skews the realm by the entry's own URL, or in Bun, whose
// Workers cannot see theirs, by an environment variable of the same name.
import { SKEW_PARAMETER, skewOrigin } from "./skewed-origin.js"

const location: Location | undefined = self.location
skewOrigin(
  Number(
    location
      ? new URL(location.href).searchParams.get(SKEW_PARAMETER)
      : process.env[SKEW_PARAMETER],
  ),
)
