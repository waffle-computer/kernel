#define _GNU_SOURCE
#define WAFFLE_SHARED_MAPPINGS
#include <sys/mman.h>
#include "mapped.h"

int main(void) {
  return exercise(update);
}
