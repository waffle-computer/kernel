/* Its library starts another program, as an engine does for a script. */
#include "core.h"

int main(void) {
  plugins[0]->work();
  return 0;
}
