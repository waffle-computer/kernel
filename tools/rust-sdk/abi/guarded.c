// Only the installed getgroups prototype needs the upstream view of unistd.h.
#define __wasilibc_unmodified_upstream
#include <unistd.h>
#include "check-type.h"
#include "guarded.h"
