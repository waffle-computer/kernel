/* Changing the owner of a file, for a user who is not root. And what the system calls itself. */
#define _GNU_SOURCE
#include "files.h"
#include <sys/utsname.h>

#define KEEP ((uid_t)-1)
#define STRANGER 1234
#define UNKNOWN_FLAG 0x40000000

static uid_t me;
static gid_t us;

static void own(void) {
  put("file", "text");
  MUST(mkdir("dir", 0755) == 0);
  MUST(symlink("file", "link") == 0);
  TRY(chown("file", me, us));
  TRY(chown("file", me, KEEP));
  TRY(chown("file", KEEP, us));
  TRY(chown("file", KEEP, KEEP));
  TRY(chown("dir", me, us));
  TRY(chown("link", me, us));
  TRY(lchown("link", me, us));
  int fd = open("file", O_RDONLY), dir = open("dir", O_RDONLY | O_DIRECTORY), here = open(".", O_RDONLY | O_DIRECTORY);
  TRY(fchown(fd, me, us));
  TRY(fchown(fd, KEEP, KEEP));
  TRY(fchown(dir, me, us));
  TRY(fchownat(here, "file", me, us, 0));
  TRY(fchownat(here, "link", me, us, AT_SYMLINK_NOFOLLOW));
  TRY(fchownat(fd, "", me, us, AT_EMPTY_PATH));
  MUST(unlink("file") == 0);
  TRY(fchown(fd, me, us));
  struct stat now;
  MUST(fstat(fd, &now) == 0);
  printf("still mine: %d\n", now.st_uid == me && now.st_gid == us);
}

static void giving_away(void) {
  put("file", "text");
  int fd = open("file", O_RDWR);
  TRY(chown("file", STRANGER, KEEP));
  TRY(chown("file", KEEP, STRANGER));
  TRY(chown("file", STRANGER, us));
  TRY(chown("file", me, STRANGER));
  TRY(chown("file", 0, 0));
  TRY(lchown("file", STRANGER, STRANGER));
  TRY(fchown(fd, STRANGER, KEEP));
  TRY(fchownat(AT_FDCWD, "file", 0, KEEP, 0));
  struct stat now = stat_of("file");
  printf("still mine: %d\n", now.st_uid == me && now.st_gid == us);
}

/* The first of these that belongs to somebody else. */
static const char *not_mine(void) {
  static const char *const paths[] = {"/usr", "/bin", "/etc", "/proc", "/dev", "/"};
  for (size_t at = 0; at < sizeof paths / sizeof *paths; at++) {
    struct stat found;
    if (stat(paths[at], &found) == 0 && found.st_uid != me) return paths[at];
  }
  must(0, "a file of somebody else");
  return "";
}
static void of_others(void) {
  const char *path = not_mine();
  struct stat found = stat_of(path);
  TRY(chown(path, me, us));
  TRY(chown(path, found.st_uid, KEEP));
  TRY(chown(path, KEEP, found.st_gid));
}

static void wrong(void) {
  put("file", "text");
  MUST(symlink("nothing", "dangling") == 0);
  MUST(symlink("loop", "loop") == 0);
  char name[300];
  memset(name, 'n', sizeof name - 1);
  name[sizeof name - 1] = 0;
  int path_only = open("file", O_PATH), file = open("file", O_RDONLY), closed = 99;
  const char *volatile none = NULL;
  MUST(path_only >= 0);
  TRY(chown("missing", me, us));
  TRY(chown("missing", STRANGER, KEEP));
  TRY(chown("missing", KEEP, KEEP));
  TRY(chown("file/more", me, us));
  TRY(chown("file/", me, us));
  TRY(chown("", me, us));
  TRY(chown(none, me, us));
  TRY(chown(name, me, us));
  TRY(chown("loop", me, us));
  TRY(lchown("loop", me, us));
  TRY(chown("dangling", me, us));
  TRY(lchown("dangling", me, us));
  TRY(fchown(closed, me, us));
  TRY(fchown(-1, KEEP, KEEP));
  TRY(fchown(path_only, me, us));
  TRY(fchownat(path_only, "", me, us, AT_EMPTY_PATH));
  TRY(fchownat(closed, "file", me, us, 0));
  TRY(fchownat(file, "file", me, us, 0));
  TRY(fchownat(closed, "/work/file", me, us, 0));
  TRY(fchownat(AT_FDCWD, "missing", me, us, UNKNOWN_FLAG));
}

static void without_a_name(void) {
  int ends[2];
  MUST(pipe(ends) == 0);
  TRY(fchown(ends[0], me, us));
  TRY(fchown(ends[1], KEEP, KEEP));
  TRY(fchown(ends[0], STRANGER, KEEP));
}

static void changed_time(void) {
  put("file", "text");
  struct stat before = stat_of("file");
  usleep(50000);
  MUST(chown("file", me, us) == 0);
  struct stat after = stat_of("file");
  printf("a later change: %d\n", after.st_ctim.tv_sec != before.st_ctim.tv_sec || after.st_ctim.tv_nsec != before.st_ctim.tv_nsec);
}

static void name_of_system(void) {
  struct utsname name;
  char release[sizeof name.release + 1] = "", host[sizeof name.nodename];
  MUST(uname(&name) == 0 && gethostname(host, sizeof host) == 0);
  int fd = open("/proc/sys/kernel/osrelease", O_RDONLY);
  MUST(fd >= 0 && read(fd, release, sizeof release - 1) > 0);
  release[strcspn(release, "\n")] = 0;
  printf("the system: %s\n", name.sysname);
  printf("its release is that of /proc: %d\n", strcmp(name.release, release) == 0);
  printf("the host has one name: %d\n", *host && strcmp(host, name.nodename) == 0);
  printf("a version: %d, a machine: %d\n", *name.version == '#', *name.machine != 0);
#ifdef __wasm__
  fprintf(stderr, "%s %s %s %s %s\n", name.sysname, name.nodename, name.release, name.version, name.machine);
#endif
}

static void begin(void) { me = getuid(), us = getgid(); }
#define WITH_IDS(scene) static void scene##_scene(void) { begin(); scene(); }
WITH_IDS(own) WITH_IDS(giving_away) WITH_IDS(of_others) WITH_IDS(wrong) WITH_IDS(without_a_name) WITH_IDS(changed_time)
SCENES({"own", own_scene}, {"giving-away", giving_away_scene}, {"of-others", of_others_scene}, {"wrong", wrong_scene},
       {"without-a-name", without_a_name_scene}, {"changed-time", changed_time_scene}, {"system", name_of_system})
