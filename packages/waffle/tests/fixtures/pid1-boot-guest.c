// Compiled C conformance guest for PID 1 boot, /dev/console, orphan reparenting,
// PID 1 signal immunity, kill(-1, sig), sync(2), and reboot(2) against waffle-v0.4.26.
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/reboot.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

static void die(const char *msg, int code) {
  fprintf(stderr, "FAIL: %s (errno=%d)\n", msg, errno);
  _exit(code);
}

static void sleep_ms(long ms) {
  struct timespec ts = { .tv_sec = ms / 1000, .tv_nsec = (ms % 1000) * 1000000L };
  nanosleep(&ts, NULL);
}

static pid_t spawn_mode(const char *self, const char *mode) {
  char *argv[] = { (char *)self, (char *)mode, NULL };
  pid_t pid = -1;
  int rc = posix_spawn(&pid, self, NULL, NULL, argv, environ);
  if (rc != 0) {
    errno = rc;
    die("posix_spawn failed", 90);
  }
  return pid;
}

static int run_library_mode(void) {
  sync();
  errno = 0;
  if (kill(-1, 0) != -1 || errno != ENOSYS) die("library kill(-1, 0) != ENOSYS", 11);
  errno = 0;
  if (kill(-1, SIGTERM) != -1 || errno != ENOSYS) die("library kill(-1, SIGTERM) != ENOSYS", 12);
  errno = 0;
  if (reboot(RB_POWER_OFF) != -1 || errno != ENOSYS) die("library reboot != ENOSYS", 13);
  printf("library-mode: ok\n");
  return 0;
}

static int run_orphan(void) {
  for (int i = 0; i < 400; i++) {
    if (getppid() == 1) break;
    sleep_ms(10);
  }
  if (getppid() != 1) die("orphan getppid() never became 1", 21);
  if (kill(1, 0) != 0) die("orphan kill(1, 0) failed", 22);
  if (kill(1, SIGKILL) != 0) die("orphan kill(1, SIGKILL) failed", 23);
  if (kill(1, SIGTERM) != 0) die("orphan kill(1, SIGTERM) failed", 24);
  if (kill(1, SIGSTOP) != 0) die("orphan kill(1, SIGSTOP) failed", 25);
  return 77;
}

static int run_midparent(const char *self) {
  (void)spawn_mode(self, "orphan");
  return 0;
}

static int run_sleeper(void) {
  for (;;) sleep_ms(1000);
  return 0;
}

static int run_broadcaster(void) {
  if (kill(-1, SIGTERM) != 0) die("broadcaster kill(-1, SIGTERM) failed", 31);
  return 0;
}

// A path-only console changes no mode through its descriptor, and fchmodat
// through a path-only /dev keeps the owner-or-root rule, as on Linux. Setting
// the current mode changes nothing even where the rule allows it.
static void check_path_only_console(void) {
  int fd = open("/dev/console", O_PATH | O_CLOEXEC);
  if (fd < 0) die("open(/dev/console, O_PATH) failed", 51);
  errno = 0;
  if (fchmod(fd, 0600) != -1 || errno != EBADF) die("path-only console fchmod != EBADF", 52);
  close(fd);
  int dev = open("/dev", O_PATH | O_DIRECTORY | O_CLOEXEC);
  struct stat info;
  if (dev < 0 || fstatat(dev, "console", &info, 0) != 0) die("stat console via /dev", 53);
  int result = fchmodat(dev, "console", info.st_mode & 07777, 0);
  int allowed = geteuid() == 0 || info.st_uid == geteuid();
  if (allowed ? result != 0 : result != -1 || errno != EPERM) {
    die("fchmodat(console) breaks the owner-or-root rule", 54);
  }
  close(dev);
}

static int run_init(const char *self) {
  if (getpid() != 1) die("init getpid() != 1", 41);
  if (getppid() != 0) die("init getppid() != 0", 42);

  int cfd = open("/dev/console", O_RDWR);
  if (cfd < 0) die("open(/dev/console) failed", 43);
  const char *banner = "c-console-ok\n";
  if (write(cfd, banner, strlen(banner)) != (ssize_t)strlen(banner)) {
    die("write(/dev/console) failed", 44);
  }
  close(cfd);
  check_path_only_console();

  sync();

  errno = 0;
  if (reboot((int)0xdeadbeefu) != -1 || errno != EINVAL) {
    die("reboot(invalid) != EINVAL", 45);
  }

  // Self-raise unhandled SIGTERM on PID 1 must be ignored.
  if (raise(SIGTERM) != 0) die("init raise(SIGTERM) failed", 46);

  // Spawn middle parent -> orphan, reap both.
  pid_t mid = spawn_mode(self, "midparent");
  int st = 0;
  if (waitpid(mid, &st, 0) != mid || !WIFEXITED(st) || WEXITSTATUS(st) != 0) {
    die("waitpid(midparent) failed", 47);
  }
  pid_t adopted = waitpid(-1, &st, 0);
  if (adopted <= 1 || !WIFEXITED(st) || WEXITSTATUS(st) != 77) {
    die("waitpid(-1) adopted orphan failed", 48);
  }

  // Spawn sleeper + broadcaster; broadcaster kills sleeper via kill(-1, SIGTERM) sparing self & PID 1.
  pid_t sleeper = spawn_mode(self, "sleeper");
  pid_t broadcaster = spawn_mode(self, "broadcaster");
  if (waitpid(broadcaster, &st, 0) != broadcaster || !WIFEXITED(st) || WEXITSTATUS(st) != 0) {
    die("waitpid(broadcaster) failed", 49);
  }
  if (waitpid(sleeper, &st, 0) != sleeper || !WIFSIGNALED(st) || WTERMSIG(st) != SIGTERM) {
    die("waitpid(sleeper) expected SIGTERM", 50);
  }

  // Clean poweroff via reboot(2).
  (void)reboot(RB_POWER_OFF);
  return 0;
}

int main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "init";
  if (strcmp(mode, "library") == 0) return run_library_mode();
  if (strcmp(mode, "orphan") == 0) return run_orphan();
  if (strcmp(mode, "midparent") == 0) return run_midparent(argv[0]);
  if (strcmp(mode, "sleeper") == 0) return run_sleeper();
  if (strcmp(mode, "broadcaster") == 0) return run_broadcaster();
  return run_init(argv[0]);
}
