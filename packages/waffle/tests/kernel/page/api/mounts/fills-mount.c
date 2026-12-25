/* Makes empty files in a directory until there is no room, and says whether they were as many as `statvfs` had said.
 * With more than one directory it only says how many MiB each may have. */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/statvfs.h>
#include <unistd.h>

static int say_sizes(int count, char **directories) {
  for (int at = 0; at < count; at++) {
    struct statvfs room;
    if (statvfs(directories[at], &room)) return 1;
    printf("%llu\n", (unsigned long long)room.f_blocks * room.f_frsize >> 20);
  }
  return 0;
}
int main(int count, char **given) {
  if (count > 2) return say_sizes(count - 1, given + 1);
  if (count != 2 || chdir(given[1])) return 1;
  struct statvfs before, after;
  if (statvfs(".", &before)) return 1;
  unsigned long made = 0;
  for (;; made++) {
    char name[16];
    snprintf(name, sizeof name, "%lu", made);
    int fd = open(name, O_WRONLY | O_CREAT, 0644);
    if (fd < 0) break;
    close(fd);
  }
  int error = errno;
  if (statvfs(".", &after)) return 1;
  printf("%lu files at the most: %s\n", (unsigned long)before.f_files, strerror(error));
  printf("%s, then %lu\n", made == before.f_ffree ? "as many as were free" : "another number", (unsigned long)after.f_ffree);
  return 0;
}
