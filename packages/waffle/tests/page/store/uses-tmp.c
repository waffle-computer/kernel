/*
 * uses-tmp make   puts files into /tmp that have the names of old ones there, and says how many names it found before that.
 * uses-tmp look   says how many files are there, and how many of them have what `make` wrote.
 */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define FOLDERS 10
#define FILES 50

static const char NEW[] = "new";

/* How many names a folder has beside `.` and `..`, or -1. */
static int names_in(const char *folder) {
  DIR *all = opendir(folder);
  if (!all) return -1;
  int count = -2;
  while (readdir(all)) count++;
  closedir(all);
  return count;
}

static int make(void) {
  int before = names_in("/tmp");
  char path[64];
  for (int i = 0; i < FOLDERS; i++) {
    snprintf(path, sizeof path, "/tmp/d%d", i);
    if (mkdir(path, 0755) != 0) return printf("mkdir: %s\n", strerror(errno)), 0;
    for (int j = 0; j < FILES; j++) {
      snprintf(path, sizeof path, "/tmp/d%d/f%d", i, j);
      int fd = open(path, O_WRONLY | O_CREAT | O_EXCL, 0644);
      if (fd < 0 || write(fd, NEW, sizeof NEW) != sizeof NEW) return printf("open: %s\n", strerror(errno)), 0;
      close(fd);
    }
  }
  printf("%d names before\n", before);
  return 0;
}

static int look(void) {
  int files = 0, right = 0;
  char path[64], text[8];
  for (int i = 0; i < FOLDERS; i++) {
    snprintf(path, sizeof path, "/tmp/d%d", i);
    files += names_in(path);
    for (int j = 0; j < FILES; j++) {
      snprintf(path, sizeof path, "/tmp/d%d/f%d", i, j);
      int fd = open(path, O_RDONLY);
      if (fd < 0) continue;
      right += read(fd, text, sizeof text) == sizeof NEW && memcmp(text, NEW, sizeof NEW) == 0;
      close(fd);
    }
  }
  printf("%d folders, %d files, %d right\n", names_in("/tmp"), files, right);
  return 0;
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  return strcmp(argv[1], "make") == 0 ? make() : look();
}
