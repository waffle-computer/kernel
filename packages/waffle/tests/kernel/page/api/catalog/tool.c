/*
 * A program that a page brings: it says how it was called, and with `wait` it stays until somebody ends it. `unlink` takes a name away,
 * and ends well whatever comes of it.
 */
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int show_program(void) {
  FILE *file = fopen("/proc/self/exe", "rb");
  if (!file) return 1;
  char bytes[4096];
  size_t count;
  while ((count = fread(bytes, 1, sizeof bytes, file)) > 0)
    if (fwrite(bytes, 1, count, stdout) != count) break;
  int failed = ferror(file) || ferror(stdout);
  fclose(file);
  return failed;
}

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "self") == 0) return show_program();
  if (argc > 2 && strcmp(argv[1], "unlink") == 0) return unlink(argv[2]), 0;
  for (int i = 0; i < argc; i++) printf("%s%s", i ? " " : "", argv[i]);
  puts("");
  fflush(stdout);
  if (argc > 1 && strcmp(argv[1], "wait") == 0)
    for (;;) sleep(1);
  return 0;
}
