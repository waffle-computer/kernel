/* Maps a file and stores something there. The file has it at the next call. With a second argument it keeps the mapping, and sleeps. It asks the kernel itself, as the C library will do it. */
#define WAFFLE_SHARED_MAPPINGS
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define PAGE 65536
#define HOUR 3600
#define TEXT "stored in a mapping"
enum { MAP = 1, UNMAP = 4 };
enum { READ_WRITE = 3 };

struct mapping {
  uint32_t bytes, bias, base, shadow, released;
};
__attribute__((import_module("runtime_fs"), import_name("mmap_shared"))) int
mmap_shared(int op, int fd, long long offset, uint32_t length, uint32_t prot, void *old,
            uint32_t old_length, void *copy, void *twin, uint32_t capacity, struct mapping *out);

static int fail(const char *what, int error) {
  fprintf(stderr, "%s: %s\n", what, strerror(error));
  return 1;
}
int main(int argc, char **argv) {
  if (argc < 2) return 2;
  int fd = open(argv[1], O_CREAT | O_TRUNC | O_RDWR, 0644);
  if (fd < 0 || ftruncate(fd, PAGE) != 0) return fail("open", errno);
  struct mapping out;
  int error = mmap_shared(MAP, fd, 0, PAGE, READ_WRITE, NULL, 0, NULL, NULL, 0, &out);
  if (error != 0) return fail("ask", error);
  char *copy = aligned_alloc(PAGE, out.bytes);
  char *twin = aligned_alloc(PAGE, out.bytes);
  error = mmap_shared(MAP, fd, 0, PAGE, READ_WRITE, NULL, 0, copy, twin, out.bytes, &out);
  if (error != 0) return fail("map", error);
  char *mapped = (char *)(uintptr_t)out.base + out.bias;
  strcpy(mapped, TEXT);
  char text[sizeof TEXT];
  if (pread(fd, text, sizeof text, 0) != sizeof text) return fail("pread", errno);
  puts(text);
  if (argc > 2) sleep(HOUR);
  error = mmap_shared(UNMAP, -1, 0, 0, 0, mapped, PAGE, NULL, NULL, 0, &out);
  return error == 0 ? 0 : fail("unmap", error);
}
