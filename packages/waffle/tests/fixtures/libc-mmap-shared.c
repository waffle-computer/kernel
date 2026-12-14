// Non-threaded shared-memory C guest exercising live MAP_SHARED memfd_create,
// file seals, copy-on-grow mmap/munmap, and shm_open/shm_unlink.
#define _GNU_SOURCE
#ifdef __wasi__
#define _WASI_EMULATED_MMAN
#endif
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

enum { WASM_PAGE = 65536 };

static void fail(int line, const char *expr) {
  fprintf(stderr, "FAIL libc-mmap-shared.c:%d: %s (errno=%d %s)\n", line, expr, errno,
          strerror(errno));
  exit(1);
}

#define CHECK(cond)                                                                                \
  do {                                                                                             \
    if (!(cond)) fail(__LINE__, #cond);                                                            \
  } while (0)

static void expect_pread(int fd, off_t offset, const char *expected) {
  size_t len = strlen(expected);
  char buf[32] = {0};
  CHECK(len < sizeof(buf));
  CHECK(pread(fd, buf, len, offset) == (ssize_t)len);
  CHECK(memcmp(buf, expected, len) == 0);
}

static void test_memfd_shared_grow_and_seals(void) {
  int fd = memfd_create("shared-pool", MFD_ALLOW_SEALING | MFD_CLOEXEC);
  CHECK(fd >= 0);
  CHECK((fcntl(fd, F_GETFD) & FD_CLOEXEC) != 0);
  CHECK(fcntl(fd, F_GET_SEALS) == 0);
  CHECK(ftruncate(fd, WASM_PAGE) == 0);

  char *first = mmap(NULL, WASM_PAGE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  CHECK(first != MAP_FAILED);
  long page_size = sysconf(_SC_PAGESIZE);
  CHECK(page_size > 0 && ((uintptr_t)first & ((uintptr_t)page_size - 1)) == 0);

  memcpy(first, "page-one-data", 13);
  expect_pread(fd, 0, "page-one-data");

  // Active writable MAP_SHARED blocks F_SEAL_WRITE with EBUSY.
  errno = 0;
  CHECK(fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE) == -1 && errno == EBUSY);

  // Copy-on-grow: enlarge the file, map 2 pages, verify preserved bytes and zero tail,
  // write page 2, then unmap the superseded first mapping.
  CHECK(ftruncate(fd, 2 * WASM_PAGE) == 0);
  char *grown = mmap(NULL, 2 * WASM_PAGE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  CHECK(grown != MAP_FAILED && grown != first);
  CHECK(memcmp(grown, "page-one-data", 13) == 0);
  CHECK(grown[WASM_PAGE] == 0);
  memcpy(grown + WASM_PAGE, "page-two-data", 13);
  CHECK(munmap(first, WASM_PAGE) == 0);

  expect_pread(fd, 0, "page-one-data");
  expect_pread(fd, WASM_PAGE, "page-two-data");

  // Unmapping the active view copies out its bytes so reads persist and F_SEAL_WRITE succeeds.
  CHECK(munmap(grown, 2 * WASM_PAGE) == 0);
  expect_pread(fd, 0, "page-one-data");
  expect_pread(fd, WASM_PAGE, "page-two-data");

  int all = F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE | F_SEAL_SEAL;
  CHECK(fcntl(fd, F_ADD_SEALS, all) == 0);
  CHECK(fcntl(fd, F_GET_SEALS) == all);
  errno = 0;
  CHECK(ftruncate(fd, WASM_PAGE) == -1 && errno == EPERM);
  errno = 0;
  CHECK(write(fd, "x", 1) == -1 && errno == EPERM);
  errno = 0;
  CHECK(fcntl(fd, F_ADD_SEALS, F_SEAL_FUTURE_WRITE) == -1 && errno == EPERM);
  CHECK(close(fd) == 0);
}

static void test_shm_open_shared_mapping(void) {
  char name[64];
  snprintf(name, sizeof(name), "/waffle-mmap-shared-%ld", (long)getpid());
  shm_unlink(name);

  int fd = shm_open(name, O_CREAT | O_EXCL | O_RDWR, 0600);
  CHECK(fd >= 0);
  CHECK(ftruncate(fd, WASM_PAGE) == 0);

  char *view = mmap(NULL, WASM_PAGE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  CHECK(view != MAP_FAILED);
  memcpy(view, "shm-live-bytes", 14);
  expect_pread(fd, 0, "shm-live-bytes");

  CHECK(munmap(view, WASM_PAGE) == 0);
  expect_pread(fd, 0, "shm-live-bytes");
  CHECK(close(fd) == 0);

  CHECK(shm_unlink(name) == 0);
  errno = 0;
  CHECK(shm_open(name, O_RDONLY, 0) == -1 && errno == ENOENT);
}

int main(void) {
  test_memfd_shared_grow_and_seals();
  test_shm_open_shared_mapping();
  puts("libc-mmap-shared: ok");
  return 0;
}
