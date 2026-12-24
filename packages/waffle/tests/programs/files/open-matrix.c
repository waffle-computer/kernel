/* Eight ways to open six names that are links, with and without a slash: main's table, which Linux made. */
#define main open_all
#include "../../fixtures/staged-open-matrix.c"
#undef main

int main(void) {
  char *arguments[] = {"open-matrix", "/work", NULL};
  return open_all(2, arguments);
}
