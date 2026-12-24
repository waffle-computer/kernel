/* A folder and a file of the time zones, which no file system of the page holds, in the hands of other processes. */
#define _GNU_SOURCE 1
#include "files.h"
#include <limits.h>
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
  int status = 0;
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
/* The ways to a file in `/etc`, and what only looks like one. */
static void to_etc(void) {
  static const char *const ways[] = {"/etc/hosts", "whole", "short", "folder/hosts", "again", "//etc//hosts",
                                     "/work/../etc/./hosts", "sub/../../etc/hosts", "sub/../whole", "folder/../etc/hosts"};
  static const char *const others[] = {"etc/hosts", "/etc/hosts/", "slash", "folder/Hosts", "/etc/hosts/x", "shut/link"};
  MUST(mkdir("sub", 0755) == 0 && mkdir("shut", 0755) == 0 && symlink("/etc/hosts", "shut/link") == 0);
  MUST(symlink("/etc/hosts", "whole") == 0 && symlink("../etc/hosts", "short") == 0 && symlink("/etc", "folder") == 0);
  MUST(symlink("whole", "again") == 0 && symlink("/etc/hosts/", "slash") == 0 && chmod("shut", 0) == 0);
  struct stat hosts = stat_of("/etc/hosts");
  int right = 0;
  for (int at = 0; at < 10; at++) right += is_same(stat_of(ways[at]), hosts) && access(ways[at], R_OK) == 0;
  printf("%d of 10 lead there\n", right);
  for (int at = 0; at < 6; at++) {
    int fd = open(others[at], O_RDONLY);
    printf("%s: %s\n", others[at], fd < 0 ? error_name(errno) : "ok");
  }
  MUST(chmod("shut", 0700) == 0);
}

/* They are for everybody to read, and for nobody here to change. */
static void kept(const char *path) {
  printf("everybody reads: %d, nobody writes: %d\n", (mode_of(path) & 0444) == 0444, (mode_of(path) & 0022) == 0);
}
static void hosts_kept(void) {
  char whole[PATH_MAX];
  OPEN("/etc/hosts", O_RDONLY);
  OPEN("/etc/hosts", O_WRONLY);
  OPEN("/etc/hosts", O_WRONLY | O_CREAT | O_EXCL);
  OPEN("/etc/hosts", O_RDONLY | O_DIRECTORY);
  kept("/etc/hosts");
  printf("a real path: %s\n", realpath("/etc/../etc/hosts", whole) ? whole : error_name(errno));
}
static void services_kept(void) {
  OPEN("/etc/services", O_RDONLY);
  OPEN("/etc/services", O_WRONLY);
  OPEN("/etc/services", O_WRONLY | O_CREAT | O_EXCL);
  OPEN("/etc/services", O_RDONLY | O_DIRECTORY);
  kept("/etc/services");
}

SCENES({"walking", walking}, {"forked", forked}, {"started", started}, {"after", after}, {"to-etc", to_etc}, {"hosts-kept", hosts_kept},
       {"services-kept", services_kept})
