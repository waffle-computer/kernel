/* The imports themselves, with places that are not in the program's memory. A refused call changes nothing. */
#define _GNU_SOURCE 1
#include "files.h"
#ifdef __wasi__
#include <wasi/wasip1.h>

enum { ROOT = 3, PAGE = 65536 };
#define ALL ((__wasi_rights_t)-1)
/* The results and lengths are 32-bit numbers, so these are places behind the last page. */
static uint32_t end(void) { return (uint32_t)__builtin_wasm_memory_size(0) * PAGE; }

int32_t raw_path_open(int32_t, int32_t, int32_t, int32_t, int32_t, int64_t, int64_t, int32_t, int32_t)
    __attribute__((__import_module__("wasi_snapshot_preview1"), __import_name__("path_open")));
int32_t raw_path_symlink(int32_t, int32_t, int32_t, int32_t, int32_t)
    __attribute__((__import_module__("wasi_snapshot_preview1"), __import_name__("path_symlink")));
int32_t raw_path_readlink(int32_t, int32_t, int32_t, int32_t, int32_t, int32_t)
    __attribute__((__import_module__("wasi_snapshot_preview1"), __import_name__("path_readlink")));
int32_t raw_path_filestat_get(int32_t, int32_t, int32_t, int32_t, int32_t)
    __attribute__((__import_module__("wasi_snapshot_preview1"), __import_name__("path_filestat_get")));
int32_t raw_fd_read(int32_t, int32_t, int32_t, int32_t)
    __attribute__((__import_module__("wasi_snapshot_preview1"), __import_name__("fd_read")));

static int32_t at(const void *place) { return (int32_t)(intptr_t)place; }
static int32_t open_at(uint32_t path, uint32_t length, int flags, uint32_t result) {
  return raw_path_open(ROOT, 1, (int32_t)path, (int32_t)length, flags, __WASI_RIGHTS_FD_READ | __WASI_RIGHTS_FD_WRITE, 0, 0,
                       (int32_t)result);
}
static void line(const char *what, int32_t error) { printf("%s: %s\n", what, error ? error_name(error) : "ok"); }
/* The next number that is free, which a refused open must not have taken. */
static int next_free(void) {
  int fd = open("/work", O_RDONLY);
  close(fd);
  return fd;
}

static void results(void) {
  static const char made[] = "work/made", data[] = "work/data";
  put("data", "abcdef");
  int before = next_free();
  uint32_t last = end();
  line("make, 1 byte too few for the number", open_at(at(made), sizeof made - 1, __WASI_OFLAGS_CREAT, last - 3));
  stats("made");
  line("empty, the same", open_at(at(data), sizeof data - 1, __WASI_OFLAGS_TRUNC, last - 3));
  line("open, the same", open_at(at(data), sizeof data - 1, 0, last - 3));
  line("open, far outside", open_at(at(data), sizeof data - 1, 0, (uint32_t)-1));
  show("data");
  printf("no number was taken: %d\n", next_free() == before);
  line("stat, 63 of 64 bytes", raw_path_filestat_get(ROOT, 1, at(data), sizeof data - 1, (int32_t)(last - 63)));
}
static void paths(void) {
  static const char name[] = "work/data";
  put("data", "abcdef");
  uint32_t last = end(), length = sizeof name - 1, fd = 0;
  char *edge = (char *)(uintptr_t)(last - length);
  char kept[sizeof name];
  memcpy(kept, edge, length);
  memcpy(edge, name, length);
  int32_t whole = open_at(last - length, length, 0, at(&fd));
  int32_t beyond = open_at(last - length, length + 1, 0, at(&fd));
  int32_t outside = open_at((uint32_t)-1, 1, 0, at(&fd));
  int32_t after = open_at(last + 1, 0, 0, at(&fd));
  int32_t empty = open_at(last, 0, 0, at(&fd));
  memcpy(edge, kept, length);
  line("a name that ends with the memory", whole);
  line("one byte more", beyond);
  line("far outside", outside);
  line("nothing, behind the end", after);
  line("nothing, at the end", empty);
}
/* No byte of the text is made up. */
static void targets(void) {
  static const char link[] = "work/link";
  uint32_t last = end();
  line("a link to a text that ends too late", raw_path_symlink((int32_t)(last - 9), 10, ROOT, at(link), sizeof link - 1));
  lstats("link");
  line("a link to a text far outside", raw_path_symlink(-16, 10, ROOT, at(link), sizeof link - 1));
  lstats("link");
}
static void outputs(void) {
  static const char link[] = "work/link";
  static char text[8];
  uint32_t last = end(), count = 7;
  MUST(symlink("target", "link") == 0);
  memset(text, '#', 7);
  line("readlink, no place for the length",
       raw_path_readlink(ROOT, at(link), sizeof link - 1, at(text), 7, (int32_t)(last - 3)));
  printf("%s\n", text);
  line("readlink, no place for the text",
       raw_path_readlink(ROOT, at(link), sizeof link - 1, (int32_t)(last - 3), 7, at(&count)));
  printf("%u\n", (unsigned)count);
}
static void reads(void) {
  static char text[8] = "#######";
  uint32_t last = end(), count = 7;
  put("data", "abcdef");
  int fd = open("data", O_RDONLY);
  struct {
    uint32_t at, length;
  } list = {(uint32_t)at(text), 3};
  line("read, no place for the length", raw_fd_read(fd, at(&list), 1, (int32_t)(last - 3)));
  line("read, a list that isn't there", raw_fd_read(fd, (int32_t)(last - 7), 1, at(&count)));
  printf("%s, %u, at %lld\n", text, (unsigned)count, (long long)lseek(fd, 0, SEEK_CUR));
}
/* The last bytes of the memory are as good as any, also after it has grown. */
static void grown(void) {
  static const char name[] = "work/data";
  put("data", "abcdef");
  for (int round = 0; round < 2; round++) {
    uint32_t last = end(), length = sizeof name - 1;
    char kept[sizeof name + 4], *edge = (char *)(uintptr_t)(last - 4 - length);
    memcpy(kept, edge, length + 4);
    memcpy(edge, name, length);
    int32_t error = open_at(last - 4 - length, length, 0, last - 4);
    int fd = *(int *)(uintptr_t)(last - 4);
    memcpy(edge, kept, length + 4);
    line("open", error);
    printf("the number works: %d\n", close(fd) == 0);
    if (round == 0) printf("grown: %d\n", __builtin_wasm_memory_grow(0, 1) != (size_t)-1);
  }
}
static void leaves(void) { printf("grown: %d\n", __builtin_wasm_memory_grow(0, 16) != (size_t)-1); }
#else
static void only_wasm(void) { puts("these are imports of WebAssembly"); }
#define results only_wasm
#define paths only_wasm
#define targets only_wasm
#define outputs only_wasm
#define reads only_wasm
#define grown only_wasm
#define leaves only_wasm
#endif

SCENES({"results", results}, {"paths", paths}, {"targets", targets}, {"outputs", outputs}, {"reads", reads}, {"grown", grown}, {"leaves", leaves})
