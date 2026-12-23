/* A folder and a file of the time zones, which no file system of the page holds, in the hands of other processes. */
#define _GNU_SOURCE 1
#include "files.h"
#include <sys/wait.h>

static int is_zone(const char *path) {
  char text[4];
  int fd = open(path, O_RDONLY), is_right = fd >= 0 && read(fd, text, 4) == 4 && memcmp(text, "TZif", 4) == 0;
  if (fd >= 0) close(fd);
  return is_right;
}
static void where(const char *who) {
  char path[256];
  printf("%s: in %s, Tokyo is there: %d\n", who, getcwd(path, sizeof path), is_zone("Tokyo"));
}
static void ended(pid_t child) {
  int status;
  MUST(child > 0 && waitpid(child, &status, 0) == child);
  printf("ended with %d\n", WIFEXITED(status) ? WEXITSTATUS(status) : -1);
}
static int in_asia(void) {
  int fd = open("/usr/share/zoneinfo/UTC", O_RDONLY);
  MUST(fd >= 0 && chdir("/usr/share/zoneinfo/Asia") == 0 && lseek(fd, 1, SEEK_SET) == 1);
  return fd;
}
static void forked(void) {
  char text[2] = "";
  int fd = in_asia();
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    where("the child");
    MUST(read(fd, text, 1) == 1 && chdir("..") == 0);
    printf("%s, UTC is there: %d\n", text, is_zone("UTC"));
    fflush(stdout);
    _exit(0);
  }
  ended(child);
  where("the parent");
  MUST(read(fd, text, 1) == 1);
  puts(text);
}
static void started(void) {
  int fd = in_asia();
  MUST(dup2(fd, 9) == 9);
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    execl("/tests/files/zones", "zones", "after", (char *)NULL);
    _exit(127);
  }
  ended(child);
}
static void after(void) {
  char text[4] = "";
  where("the new program");
  MUST(read(9, text, 3) == 3);
  puts(text);
}
static void walking(void) {
  MUST(symlink("/usr/share/zoneinfo", "zones") == 0 && symlink("zones/Asia/../UTC", "utc") == 0);
  printf("through links: %d %d\n", is_zone("zones/Asia/Tokyo"), is_zone("utc"));
  printf("with dots: %d\n", is_zone("/usr/../usr/share/./zoneinfo//Asia/../Asia/Tokyo"));
  printf("in small letters: %d %d\n", is_zone("zones/asia/Tokyo"), is_zone("zones/Asia/tokyo"));
  stats("zones/Asia/Nowhere");
  stats("zones/UTC/");
  stats("zones/UTC/x");
  struct stat share = stat_of("/usr/share"), above = stat_of("zones/.."), top = stat_of("zones"), up = stat_of("zones/Asia/..");
  printf("the parents are right: %d %d\n", is_same(share, above), is_same(top, up));
  int dir = open("zones", O_RDONLY | O_DIRECTORY);
  OPEN_AT(dir, "Asia/Tokyo", O_RDONLY);
  OPEN_AT(dir, "../zoneinfo/UTC", O_RDONLY);
}

SCENES({"walking", walking}, {"forked", forked}, {"started", started}, {"after", after})
