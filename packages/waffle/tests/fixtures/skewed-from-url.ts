// Import this first in a Worker entry: it skews the realm by the entry's own URL.
import { SKEW_PARAMETER, skewOrigin } from "./skewed-origin.js"

skewOrigin(Number(new URL(self.location.href).searchParams.get(SKEW_PARAMETER) ?? 0))
