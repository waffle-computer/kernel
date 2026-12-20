// Differential Linux-parity fixture for filesystem and system information:
// statfs/fstatfs and their <linux/magic.h> types, statvfs, sysinfo, getrandom,
// getentropy and the unprivileged mount calls. Built natively and against
// Waffle's libc; both print libc-statfs-parity.expected.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/magic.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/mount.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/statvfs.h>
#include <sys/sysinfo.h>
#include <unistd.h>

#include "libc-fixture.h"

#ifndef ANON_INODE_FS_MAGIC
#define ANON_INODE_FS_MAGIC 0x09041934
#endif

// Seconds sysinfo's uptime may differ from /proc/uptime's, read just before.
enum { UPTIME_SLACK = 2, ENTROPY_MAX = 256, RANDOM_BYTES = 32 };

static const char *error_name(int error) {
  switch (error) {
  case 0:
    return "ok";
  case EBADF:
    return "EBADF";
  case ENOENT:
    return "ENOENT";
  case EINVAL:
    return "EINVAL";
  case EIO:
    return "EIO";
  case EPERM:
    return "EPERM";
  case EFAULT:
    return "EFAULT";
  default:
    return "other";
  }
}

static const char *outcome(long result) {
  return error_name(result < 0 ? errno : 0);
}

static int type_of_path(const char *path, unsigned long magic) {
  struct statfs info;
  check(statfs(path, &info) == 0, path);
  return (unsigned long)info.f_type == magic;
}

static int type_of_fd(int fd, unsigned long magic) {
  struct statfs info;
  check(fstatfs(fd, &info) == 0, "fstatfs");
  return (unsigned long)info.f_type == magic;
}

static void check_types(void) {
  say("statfs: proc=%d devpts=%d\n", type_of_path("/proc", PROC_SUPER_MAGIC),
      type_of_path("/dev/pts", DEVPTS_SUPER_MAGIC));

  int pipes[2], sockets[2];
  check(pipe(pipes) == 0, "pipe");
  check(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sockets) == 0, "socketpair");
  int event = eventfd(0, EFD_CLOEXEC);
  check(event >= 0, "eventfd");
  say("fstatfs: pipe=%d socket=%d eventfd=%d\n", type_of_fd(pipes[0], PIPEFS_MAGIC),
      type_of_fd(sockets[0], SOCKFS_MAGIC), type_of_fd(event, ANON_INODE_FS_MAGIC));
  check(close(event) == 0 && close(sockets[0]) == 0 && close(sockets[1]) == 0, "close");
  check(close(pipes[0]) == 0 && close(pipes[1]) == 0, "close pipe");

  // A path-only descriptor answers fstatfs like the path itself.
  struct statfs by_path, by_fd;
  int fd = open("/proc", O_PATH | O_DIRECTORY | O_CLOEXEC);
  check(fd >= 0 && statfs("/proc", &by_path) == 0 && fstatfs(fd, &by_fd) == 0, "path-only");
  say("fstatfs path-only: same-type=%d same-bsize=%d\n", by_fd.f_type == by_path.f_type,
      by_fd.f_bsize == by_path.f_bsize);
  check(close(fd) == 0, "close path-only");

  struct statfs ignored;
  const char *missing = outcome(statfs("/proc/missing-entry", &ignored));
  const char *closed = outcome(fstatfs(-1, &ignored));
  say("statfs errors: missing=%s bad-fd=%s\n", missing, closed);

  struct statvfs vfs;
  check(statvfs("/proc", &vfs) == 0, "statvfs");
  say("statvfs: bsize=%d namemax=%d\n", vfs.f_bsize > 0, vfs.f_namemax > 0);
}

static double proc_uptime(void) {
  FILE *file = fopen("/proc/uptime", "r");
  check(file != NULL, "open /proc/uptime");
  double seconds = -1;
  check(fscanf(file, "%lf", &seconds) == 1 && fclose(file) == 0, "read /proc/uptime");
  return seconds;
}

static void check_sysinfo(void) {
  double before = proc_uptime();
  struct sysinfo info;
  memset(&info, 0xff, sizeof info);
  check(sysinfo(&info) == 0, "sysinfo");
  double after = proc_uptime();
  say("sysinfo: procs=%d mem_unit=%d ram=%d free<=total=%d uptime=%d\n", info.procs > 0,
      info.mem_unit >= 1, info.totalram > 0, info.freeram <= info.totalram,
      (double)info.uptime >= before - UPTIME_SLACK && (double)info.uptime <= after + UPTIME_SLACK);
  say("nprocs: online=%d configured>=online=%d\n", get_nprocs() >= 1,
      get_nprocs_conf() >= get_nprocs());
}

static void check_loadavg(void) {
  enum { WINDOWS = 3, ATTEMPTS = 8 };
  for (int attempt = 0; attempt < ATTEMPTS; ++attempt) {
    struct sysinfo before, after;
    double loads[WINDOWS] = {-1, -1, -1};
    check(sysinfo(&before) == 0, "sysinfo before getloadavg");
    check(getloadavg(loads, WINDOWS) == WINDOWS, "getloadavg");
    check(sysinfo(&after) == 0, "sysinfo after getloadavg");
    // A load update between the calls makes this sample inconclusive.
    if (memcmp(before.loads, after.loads, sizeof before.loads) != 0) continue;
    for (int i = 0; i < WINDOWS; ++i)
      check(loads[i] == before.loads[i] / (double)(1UL << SI_LOAD_SHIFT), "load average");
    return;
  }
  check(0, "no stable load sample");
}

static void check_random(void) {
  unsigned char first[RANDOM_BYTES] = {0}, second[RANDOM_BYTES] = {0};
  say("getrandom: default=%d nonblock=%d insecure=%d empty=%d\n",
      getrandom(first, sizeof first, 0) == RANDOM_BYTES,
      getrandom(second, sizeof second, GRND_NONBLOCK) == RANDOM_BYTES,
      getrandom(second, sizeof second, GRND_INSECURE) == RANDOM_BYTES,
      getrandom(NULL, 0, 0) == 0);
  say("getrandom differs=%d\n", memcmp(first, second, sizeof first) != 0);
  // GRND_RANDOM with GRND_INSECURE is left out: the kernel refuses it, but
  // glibc's vDSO getrandom (2.41 and later) answers it without the kernel.
  say("getrandom errors: unknown-flag=%s\n", outcome(getrandom(first, sizeof first, 0x80)));

  unsigned char entropy[ENTROPY_MAX + 1];
  const char *full = outcome(getentropy(entropy, ENTROPY_MAX));
  const char *over = outcome(getentropy(entropy, ENTROPY_MAX + 1));
  say("getentropy: 256=%s 257=%s\n", full, over);
}

// An unprivileged process cannot mount. The native oracle never calls these
// as root, where they would change its host.
static void check_mount(void) {
  check(mkdir("statfs-target", 0755) == 0, "mkdir target");
  const char *mounted = "EPERM", *unmounted = "EPERM", *detached = "EPERM";
#ifndef __wasi__
  if (geteuid() == 0) {
    check(rmdir("statfs-target") == 0, "remove target");
    say("mount: %s umount: %s umount2: %s\n", mounted, unmounted, detached);
    return;
  }
#endif
  mounted = outcome(mount("none", "statfs-target", "tmpfs", MS_NOSUID, NULL));
  unmounted = outcome(umount("statfs-target"));
  detached = outcome(umount2("statfs-target", MNT_DETACH));
  say("mount: %s umount: %s umount2: %s\n", mounted, unmounted, detached);
  check(rmdir("statfs-target") == 0, "remove target");
}

int main(void) {
  check_types();
  check_sysinfo();
  check_loadavg();
  check_random();
  check_mount();
  return 0;
}
