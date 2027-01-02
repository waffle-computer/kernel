/*
 * Are the bytes right when somebody changes a file whose next pages the disk may have brought ahead? The file is larger than what stays
 * in memory. changed-ahead FILE
 */
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

enum { PAGE = 4096, PAGES = 6144 };
/* What a page has depends on how often it was written. */
enum { FIRST, CHANGED, APPENDED, AGAIN };
static unsigned char page[PAGE], want[PAGE];

static void check(int ok, const char *what, long at) {
  if (ok) return;
  printf("wrong: %s at page %ld\n", what, at);
  exit(1);
}
static void fill(unsigned char *to, long index, int version) {
  for (int i = 0; i < PAGE; i++) to[i] = index * 31 + i * 7 + version * 101;
}
static void expect(int fd, long index, int version, const char *what) {
  fill(want, index, version);
  check(read(fd, page, PAGE) == PAGE, what, index);
  check(memcmp(page, want, PAGE) == 0, what, index);
}
static void writes(int fd, long index, int version) {
  fill(page, index, version);
  check(pwrite(fd, page, PAGE, index * (off_t)PAGE) == PAGE, "pwrite", index);
}
/* Reads some pages, changes one just ahead, and goes on through either descriptor. Answers how many were changed. */
static long changes(int writer, int reader, int shared) {
  long at = 0, changed = 0;
  while (at < PAGES - 8) {
    for (int i = 0; i < 3; i++, at++) expect(i % 2 ? shared : reader, at, FIRST, "read");
    writes(writer, at + 1, CHANGED);
    expect(shared, at++, FIRST, "before the change");
    expect(reader, at++, CHANGED, "the change");
    changed++;
  }
  for (; at < PAGES; at++) expect(reader, at, FIRST, "the rest");
  check(read(reader, page, PAGE) == 0, "the end", at);
  return changed;
}
static void appends(const char *path, int shared) {
  int append = open(path, O_WRONLY | O_APPEND);
  for (long at = PAGES; at < PAGES + 3; at++) {
    fill(page, at, APPENDED);
    check(write(append, page, PAGE) == PAGE, "append", at);
    expect(shared, at, APPENDED, "appended");
  }
  close(append);
}
/* Behind the cut are pages that the disk may have brought already. */
static void cut(int writer, int reader, int shared) {
  for (long i = 0; i < PAGES; i++) writes(writer, i, AGAIN);
  check(lseek(reader, 0, SEEK_SET) == 0, "seek", 0);
  for (long at = 0; at < 10; at++) expect(reader, at, AGAIN, "again");
  check(ftruncate(writer, 12 * PAGE + 100) == 0, "ftruncate", 12);
  expect(shared, 10, AGAIN, "before the cut");
  expect(reader, 11, AGAIN, "before the cut");
  check(read(reader, page, PAGE) == 100 && read(reader, page, PAGE) == 0, "the cut", 12);
}

int main(int count, char **words) {
  if (count < 2) return 2;
  int writer = open(words[1], O_RDWR | O_CREAT | O_TRUNC, 0644);
  check(writer >= 0, "open", 0);
  for (long i = 0; i < PAGES; i++) writes(writer, i, FIRST);
  int reader = open(words[1], O_RDONLY), shared = dup(reader);
  long changed = changes(writer, reader, shared);
  appends(words[1], shared);
  cut(writer, reader, shared);
  printf("right, %ld changes\n", changed);
  return unlink(words[1]) != 0;
}
