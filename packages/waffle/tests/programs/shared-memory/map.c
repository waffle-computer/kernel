/* One process maps a file with MAP_SHARED: what it writes is in the file, and what is written to the file is there. */
#define _GNU_SOURCE
#include <pthread.h>
#include <sys/mman.h>

#include "pieces.h"
/* `<pthread.h>` is here only so that it gets a memory that others can map. */
#define BOTH (PROT_READ | PROT_WRITE)

static const char *try_map(size_t length, int prot, int flags, int fd, off_t offset) {
  void *at = mmap(NULL, length, prot, flags, fd, offset);
  const char *text = outcome(at != MAP_FAILED);
  if (at != MAP_FAILED) munmap(at, length);
  return text;
}

static void live(void) {
  int fd = memory_file(1);
  char *mapped = SHARED(fd, 1);
  printf("zeros at first: %d\n", mapped[0] == 0 && mapped[page_bytes() - 1] == 0);
  memcpy(mapped, "stored", 6);
  printf("a store, read from the file: %s\n", bytes_at(fd, 0, 6));
  MUST(pwrite(fd, "written", 7, 100) == 7);
  printf("a write, seen in memory: %.7s\n", mapped + 100);
  MUST(lseek(fd, 200, SEEK_SET) == 200 && write(fd, "moved", 5) == 5);
  printf("and one at the position: %.5s\n", mapped + 200);
  mapped[page_bytes() - 1] = 'z';
  printf("the last byte: %s\n", bytes_at(fd, page_bytes() - 1, 1));
  MUST(munmap(mapped, page_bytes()) == 0);
  printf("after munmap: %s %s\n", bytes_at(fd, 0, 6), bytes_at(fd, 100, 7));
  mapped = SHARED(fd, 1);
  printf("mapped once more: %.6s %.7s\n", mapped, mapped + 100);
}

/* The program has the same bytes at two addresses. */
static void twice(void) {
  int fd = memory_file(1);
  char *one = SHARED(fd, 1), *two = SHARED(fd, 1);
  strcpy(one, "first");
  printf("through the second: %s\n", two);
  strcpy(two, "second");
  printf("through the first: %s\n", one);
  MUST(munmap(one, page_bytes()) == 0);
  strcat(two, " alone");
  printf("without the first: %s\n", bytes_at(fd, 0, 12));
}

/* What a window does when it gets larger: a longer file, a second mapping, and the first one goes. */
static void grows(void) {
  int fd = memory_file(1);
  char *small = SHARED(fd, 1);
  strcpy(small, "before");
  MUST(ftruncate(fd, (off_t)PIECE(3)) == 0);
  char *large = SHARED(fd, 3);
  printf("the old bytes: %s, the new ones are zero: %d\n", large,
         large[PIECE(1)] == 0 && large[PIECE(3) - 1] == 0);
  strcpy(large + PIECE(2), "third");
  strcpy(large, "after");
  printf("in the file: %s %s\n", bytes_at(fd, 0, 5), bytes_at(fd, PIECE(2), 5));
  printf("in the old one: %s\n", small);
  strcpy(small, "still");
  printf("from the old one: %s\n", large);
  MUST(munmap(small, PIECE(1)) == 0);
  strcpy(large, "alone");
  printf("without it: %s\n", bytes_at(fd, 0, 5));
}

static void shrinks(void) {
  int fd = memory_file(2);
  char *mapped = SHARED(fd, 2);
  strcpy(mapped, "stays");
  strcpy(mapped + PIECE(1), "goes");
  printf("in the file at first: %s\n", bytes_at(fd, PIECE(1), 4));
  MUST(ftruncate(fd, (off_t)PIECE(1)) == 0);
  printf("the file is shorter: %d\n", lseek(fd, 0, SEEK_END) == (off_t)PIECE(1));
  MUST(ftruncate(fd, (off_t)PIECE(2)) == 0);
  printf("what stayed: %s, what went is zero: %d\n", mapped, mapped[PIECE(1)] == 0);
  printf("in the file: %s\n", bytes_at(fd, PIECE(1), 4));
}

static void keeps(void) {
  int fd = named_file("/keeps");
  int reader = shm_open("/keeps", O_RDONLY, 0);
  MUST(reader >= 0 && ftruncate(fd, (off_t)PIECE(1)) == 0);
  char *mapped = SHARED(fd, 1);
  MUST(close(fd) == 0);
  strcpy(mapped, "closed");
  printf("after close: %s\n", bytes_at(reader, 0, 6));
  MUST(shm_unlink("/keeps") == 0);
  strcpy(mapped, "unlinked");
  printf("after unlink: %s\n", bytes_at(reader, 0, 8));
  MUST(close(reader) == 0);
  strcpy(mapped, "alone");
  printf("with nothing but the mapping: %s\n", mapped);
}

static void refused(void) {
  int fd = named_file("/refused"), ends[2];
  int reader = shm_open("/refused", O_RDONLY, 0), folder = open("/dev/shm", O_RDONLY);
  int writer = open("/dev/shm/refused", O_WRONLY);
  MUST(reader >= 0 && writer >= 0 && folder >= 0 && pipe(ends) == 0);
  MUST(ftruncate(fd, (off_t)PIECE(1)) == 0 && shm_unlink("/refused") == 0);
  size_t page = page_bytes();
  printf("to write, with one for reading: %s\n", try_map(page, BOTH, MAP_SHARED, reader, 0));
  printf("to read, with the same: %s\n", try_map(page, PROT_READ, MAP_SHARED, reader, 0));
  printf("a private copy: %s\n", try_map(page, BOTH, MAP_PRIVATE, reader, 0));
  printf("with one that can only write: %s\n", try_map(page, PROT_WRITE, MAP_SHARED, writer, 0));
  printf("no length: %s\n", try_map(0, BOTH, MAP_SHARED, fd, 0));
  printf("an odd place: %s\n", try_map(page, BOTH, MAP_SHARED, fd, 100));
  printf("neither shared nor private: %s\n", try_map(page, BOTH, 0, fd, 0));
  printf("no file: %s\n", try_map(page, BOTH, MAP_SHARED, 1000, 0));
  printf("a folder: %s\n", try_map(page, PROT_READ, MAP_SHARED, folder, 0));
  printf("a pipe: %s\n", try_map(page, PROT_READ, MAP_SHARED, ends[0], 0));
}

/* Two parts of one file, neither at its start. */
static void parts(void) {
  int fd = memory_file(3);
  char *second = MAP(PIECE(1), BOTH, MAP_SHARED, fd, (off_t)PIECE(1));
  char *third = MAP(PIECE(1), BOTH, MAP_SHARED, fd, (off_t)PIECE(2));
  strcpy(second, "two");
  strcpy(third, "three");
  printf("in the file: %s %s %s\n", bytes_at(fd, 0, 3), bytes_at(fd, PIECE(1), 3),
         bytes_at(fd, PIECE(2), 5));
  MUST(munmap(second, PIECE(1)) == 0);
  MUST(pwrite(fd, "THREE", 5, (off_t)PIECE(2)) == 5);
  printf("the other one goes on: %s\n", third);
}

/* A mapping can go in two steps. */
static void halves(void) {
  int fd = memory_file(2);
  char *mapped = SHARED(fd, 2);
  strcpy(mapped, "one");
  strcpy(mapped + PIECE(1), "two");
  printf("the second half: %s\n", outcome(munmap(mapped + PIECE(1), PIECE(1)) == 0));
  strcpy(mapped, "ONE");
  printf("in the file: %s %s\n", bytes_at(fd, 0, 3), bytes_at(fd, PIECE(1), 3));
  printf("the first half: %s\n", outcome(munmap(mapped, PIECE(1)) == 0));
}

/* The end of a file that isn't as long as its last page. */
static void tail(void) {
  int fd = memory_file(1);
  MUST(ftruncate(fd, 10) == 0 && pwrite(fd, "0123456789", 10, 0) == 10);
  char *mapped = MAP(10, BOTH, MAP_SHARED, fd, 0);
  printf("behind the end is a zero: %d\n", mapped[10] == 0);
  memcpy(mapped + 8, "XYZ", 3);
  char bytes[20];
  ssize_t got = pread(fd, bytes, sizeof bytes, 0);
  printf("the file has %zd bytes: %.*s\n", got, (int)got, bytes);
  printf("munmap with the same length: %s\n", outcome(munmap(mapped, 10) == 0));
}

static void private_copy(void) {
  int fd = memory_file(1);
  char *shared = SHARED(fd, 1);
  strcpy(shared, "shared");
  char *mine = MAP(PIECE(1), BOTH, MAP_PRIVATE, fd, 0);
  printf("it begins with: %s\n", mine);
  strcpy(mine, "mine");
  printf("a store stays there: %s, %s\n", shared, bytes_at(fd, 0, 6));
}

/* Only to read, and through a descriptor that can do no more. It is no copy. */
static void read_only(void) {
  int fd = named_file("/read"), reader = shm_open("/read", O_RDONLY, 0);
  MUST(reader >= 0 && ftruncate(fd, (off_t)PIECE(1)) == 0 && shm_unlink("/read") == 0);
  const char *seen = MAP(PIECE(1), PROT_READ, MAP_SHARED, reader, 0);
  MUST(pwrite(fd, "written", 7, 0) == 7);
  printf("a write: %s\n", seen);
  char *writer = SHARED(fd, 1);
  strcpy(writer, "stored");
  printf("a store: %s\n", seen);
}

static void synced(void) {
  int fd = memory_file(2);
  char *mapped = SHARED(fd, 2);
  strcpy(mapped, "synced");
  printf("MS_SYNC: %s\n", outcome(msync(mapped, PIECE(2), MS_SYNC) == 0));
  printf("MS_ASYNC: %s\n", outcome(msync(mapped, PIECE(1), MS_ASYNC) == 0));
  printf("MS_INVALIDATE: %s\n", outcome(msync(mapped, PIECE(1), MS_SYNC | MS_INVALIDATE) == 0));
  printf("both ways: %s\n", outcome(msync(mapped, PIECE(1), MS_SYNC | MS_ASYNC) == 0));
  printf("an odd address: %s\n", outcome(msync(mapped + 1, PIECE(1), MS_SYNC) == 0));
  printf("it is still there: %s, %s\n", mapped, bytes_at(fd, 0, 6));
}

/* Another thread of the program writes, and this one reads the file. */
static void *stores(void *mapped) {
  strcpy(mapped, "thread");
  return NULL;
}
static void from_thread(void) {
  int fd = memory_file(1);
  pthread_t thread;
  MUST(pthread_create(&thread, NULL, stores, SHARED(fd, 1)) == 0 && pthread_join(thread, NULL) == 0);
  printf("a store of another thread: %s\n", bytes_at(fd, 0, 6));
}

int main(int argc, char **argv) {
  static const struct scene scenes[] = {
      {"live", live},       {"twice", twice},     {"grows", grows},   {"shrinks", shrinks},
      {"keeps", keeps},     {"refused", refused}, {"parts", parts},   {"halves", halves},
      {"tail", tail},       {"private", private_copy}, {"read-only", read_only},
      {"synced", synced},   {"thread", from_thread},
  };
  return PLAY(scenes, argc, argv);
}
