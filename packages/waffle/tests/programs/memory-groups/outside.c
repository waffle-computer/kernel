/* A program with a memory of its own has no group that a child could join. */
#include <stdio.h>
#include <string.h>

#ifdef __wasm__
__attribute__((import_module("runtime_proc"), import_name("spawn"))) int raw_spawn(const void *request, size_t size);
enum { SHARE_MEMORY = 0x1000 };
int main(void) {
  char *args[] = {"echo", "started", 0};
  struct {
    const char *path;
    char *const *args, *const *environment;
    const void *search, *actions, *mask, *defaults;
    int flags, group;
  } request = {.path = "/usr/bin/echo", .args = args, .flags = SHARE_MEMORY};
  int answer = raw_spawn(&request, sizeof request);
  printf("a child in the memory of a program that is in no group: %s\n", answer < 0 ? strerror(-answer) : "started");
  return 0;
}
#else
int main(void) { return 1; }
#endif
