// `getdents64` for a C library that does not have it yet. It is put in front of main's `procfs-links.c`.
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dirent.h>
#include <errno.h>
#include <string.h>
#include <unistd.h>

struct listed {
  unsigned short d_reclen;
  char d_name[62];
};
static ssize_t list(int fd, void *into, size_t size) {
  DIR *dir = fdopendir(dup(fd));
  if (!dir) return -1;
  struct listed *next = into;
  errno = 0;
  for (struct dirent *entry; (char *)(next + 1) <= (char *)into + size && (entry = readdir(dir)); next++) {
    next->d_reclen = sizeof *next;
    strncpy(next->d_name, entry->d_name, sizeof next->d_name - 1);
    next->d_name[sizeof next->d_name - 1] = 0;
  }
  int failed = errno;
  closedir(dir);
  errno = failed;
  return failed ? -1 : (char *)next - (char *)into;
}
#undef dirent64
#undef getdents64
#define dirent64 listed
#define getdents64 list
