/* The time zones and `/etc/localtime`, in calls that no shell makes. */
#define _GNU_SOURCE 1
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <unistd.h>
#include "../../../guests/terminals/inotify.h"

static const uint32_t CHANGES = IN_CREATE | IN_DELETE | IN_MODIFY | IN_MOVED_FROM | IN_MOVED_TO;
static const char TOKYO[] = "/usr/share/zoneinfo/Asia/Tokyo";
static const char LOCALTIME[] = "/etc/localtime";

static int is_zone(const char *path) {
  char text[4];
  int fd = open(path, O_RDONLY);
  int is_right = fd >= 0 && read(fd, text, 4) == 4 && memcmp(text, "TZif", 4) == 0;
  if (fd >= 0) close(fd);
  return is_right;
}
static int watching(void) {
  char events[4096];
  int fd = inotify_init1(IN_NONBLOCK);
  int watch = inotify_add_watch(fd, "/usr/share/zoneinfo", CHANGES);
  int below = inotify_add_watch(fd, "/usr/share/zoneinfo/Asia", CHANGES);
  printf("watched: %d %d\n", watch > 0, below > 0);
  printf("read: %d %d\n", is_zone("/usr/share/zoneinfo/UTC"), is_zone(TOKYO));
  printf("heard: %d\n", (int)read(fd, events, sizeof events));
  printf("ended: %d %d\n", inotify_rm_watch(fd, watch), close(fd));
  return 0;
}
static int by_path(void) {
  char byte, name[32];
  struct statfs file, link;
  struct stat found, zone;
  int path = open(LOCALTIME, O_PATH);
  int itself = open(LOCALTIME, O_PATH | O_NOFOLLOW);
  printf("the zone: %d\n", fstat(path, &found) == 0 && stat(TOKYO, &zone) == 0 && found.st_ino == zone.st_ino);
  printf("a link: %d\n", fstat(itself, &found) == 0 && S_ISLNK(found.st_mode));
  printf("statfs: %d %d %d\n", statfs(LOCALTIME, &file), fstatfs(path, &file), fstatfs(itself, &link));
  int count = (int)read(path, &byte, 1);
  printf("read: %d %s\n", count, strerror(errno));
  snprintf(name, sizeof name, "/proc/self/fd/%d", path);
  printf("again: %d\n", is_zone(name));
  int folder = open(name, O_RDONLY | O_DIRECTORY);
  printf("as a folder: %d %s\n", folder, strerror(errno));
  return 0;
}
int main(int count, char **args) {
  if (count == 2 && strcmp(args[1], "watching") == 0) return watching();
  return by_path();
}
