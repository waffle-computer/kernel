#pragma once
#include <stdatomic.h>
#include "pieces.h"

static void *update(void *memory) {
  char *bytes = memory;
  memcpy(bytes + PIECE(1) - 1, "xy", 2);
  atomic_int *counter = (atomic_int *)bytes;
  MUST(atomic_fetch_add(counter, 1) == 41);
  return NULL;
}

static int exercise(void *(*change)(void *)) {
  const size_t page = PIECE(1);
  const size_t length = 2 * page;
  const int both = PROT_READ | PROT_WRITE;
  int fd = memory_file(3);
  int reader = dup(fd);
  MUST(reader >= 0);
  int value = 40;
  MUST(pwrite(fd, &value, sizeof value, page) == sizeof value);
  char *view = MAP(page, PROT_READ, MAP_SHARED, fd, page);
  MUST(*(volatile int *)view == value);
  value++;
  MUST(pwrite(fd, &value, sizeof value, page) == sizeof value);
  MUST(*(volatile int *)view == value);
  MUST(close(fd) == 0);
  MUST(mprotect(view, page, both) == 0);
  char *grown = mremap(view, page, length, MREMAP_MAYMOVE);
  MUST(grown != MAP_FAILED);
  MUST(grown[page] == 0);
  char *alias = MAP(length, both, MAP_SHARED, reader, page);
  MUST(munmap(grown, length) == 0);
  change(alias);
  MUST(msync(alias, length, MS_SYNC) == 0);
  MUST(pread(reader, &value, sizeof value, page) == sizeof value && value == 42);
  MUST(strcmp(bytes_at(reader, length - 1, 2), "xy") == 0);
  MUST(munmap(alias, page) == 0);
  MUST(fcntl(reader, F_ADD_SEALS, F_SEAL_WRITE) == -1 && errno == EBUSY);
  alias[length - 1] = 'z';
  MUST(munmap(alias + page, page) == 0);
  MUST(fcntl(reader, F_ADD_SEALS, F_SEAL_WRITE) == 0);
  MUST(strcmp(bytes_at(reader, 3 * page - 1, 1), "z") == 0);
  MUST(close(reader) == 0);
  puts("shared mapping ok");
  return 0;
}
