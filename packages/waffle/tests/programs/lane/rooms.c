/* Buffers with far more room than the answer needs, and a folder whose list is longer than most buffers. */
#include "other-half.h"
#include <dirent.h>
#include <sys/stat.h>
#ifdef __wasi__
#include <wasi/api.h>
#else
#include <sys/syscall.h>
#endif

enum { FILES = 700, NAME = 200 };

/* How many entries one call lists that has room for all of them, apart from the folder's own two, and how many are twice there. */
static int listed(int fd, int *twice) {
  static char seen[FILES];
  int count = 0;
  *twice = 0;
#ifdef __wasi__
  __wasi_size_t used = 0;
  if (__wasi_fd_readdir(fd, (uint8_t *)large, LARGE, 0, &used)) return -1;
  for (size_t at = 0; at < used;) {
    __wasi_dirent_t entry;
    memcpy(&entry, large + at, sizeof entry);
    const char *name = large + at + sizeof entry;
    at += sizeof entry + entry.d_namlen;
#else
  long used = syscall(SYS_getdents64, fd, large, LARGE);
  for (long at = 0; at < used;) {
    const struct dirent *entry = (const struct dirent *)(large + at);
    const char *name = entry->d_name;
    at += entry->d_reclen;
#endif
    if (name[0] == '.') continue;
    int number = atoi(name);
    if (number < 0 || number >= FILES) return -2;
    *twice += seen[number]++;
    count++;
  }
  return count;
}
static void long_name(int number, char *name) {
  memset(name, 'x', NAME);
  name[snprintf(name, NAME, "%03d", number)] = 'x';
  name[NAME] = 0;
}

int main(void) {
  char name[NAME + 1];
  int twice;
  enter_folder();
  printf("getcwd: %d\n", getcwd(large, LARGE) && !strcmp(strrchr(large, '/'), strrchr(folder, '/')));
  if (symlink("there", "link")) perror("symlink");
  printf("readlink: %d\n", (int)readlink("link", large, LARGE));
  printf("it is there: %d\n", !memcmp(large, "there", 5));
  unlink("link");
  for (int i = 0; i < FILES; i++) long_name(i, name), close(open(name, O_CREAT | O_WRONLY, 0600));
  int fd = open(".", O_RDONLY | O_DIRECTORY), count = listed(fd, &twice);
  printf("files in one list: %d, twice %d\n", count, twice);
  close(fd);
  for (int i = 0; i < FILES; i++) long_name(i, name), unlink(name);
  leave_folder();
  return 0;
}
