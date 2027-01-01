#define _GNU_SOURCE
#define _WASI_EMULATED_MMAN
#ifndef __wasip1__
#error "The Waffle ABI requires the Preview 1 C sysroot"
#endif

#if defined(RUST_ATOMICS) != defined(__wasm_atomics__)
#error "Mismatched C and Rust thread profiles"
#endif

#include <sys/stat.h>
#include <sys/mman.h>
#include <sys/file.h>
#include <sys/uio.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <pty.h>
#include <unistd.h>
#include <fcntl.h>
#include <limits.h>
#include <malloc.h>
#include <dirent.h>
#include <errno.h>
#include <time.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <pwd.h>
#include <grp.h>
#include <semaphore.h>
#include <sys/statvfs.h>
#include <sys/statfs.h>
#include <sys/sysinfo.h>
#include <sys/mount.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <linux/magic.h>
#include <sys/utsname.h>
#include <poll.h>
#include <sched.h>
#include <sys/wait.h>
#include <signal.h>
#include <pthread.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <sys/un.h>
#include <net/if.h>
#include <ifaddrs.h>
#include <netdb.h>
#include <resolv.h>
#include <sys/time.h>
#include <arpa/inet.h>
#include <netinet/tcp.h>
#include <sys/select.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/inotify.h>
#include <sys/timerfd.h>
#include <sys/signalfd.h>
#include <spawn.h>
#include <stddef.h>
#include <stdint.h>

struct fact {
  const char *expression;
  uintptr_t value;
};

#include "check-type.h"
#include "facts.h"

void check_value(size_t i, uint32_t actual) {
  if (facts[i].value == actual)
    return;
  fprintf(stderr, "%s differs, C %u, Rust %u\n", facts[i].expression, (unsigned)facts[i].value,
          (unsigned)actual);
  exit(EXIT_FAILURE);
}

void check_bytes(size_t i, const void *actual, size_t size) {
  if (!memcmp((const void *)facts[i].value, actual, size))
    return;
  fprintf(stderr, "%s differs\n", facts[i].expression);
  exit(EXIT_FAILURE);
}

_Static_assert((uintptr_t)SIG_DFL == 0, "default disposition");
_Static_assert((uintptr_t)SIG_IGN == UINTPTR_MAX - 1, "ignored disposition");
_Static_assert((uintptr_t)SIG_ERR == UINTPTR_MAX, "invalid disposition");
// The Rust sigqueue is a wrapper, so the generated checks skip it. It passes the union by address
// because C takes it by value and wasm32 passes a by-value union indirectly.
CHECK_TYPE(&sigqueue, int (*)(pid_t, int, union sigval));
_Static_assert(sizeof(siginfo_t) == 136, "siginfo_t size");
_Static_assert(_Alignof(siginfo_t) == 8, "siginfo_t align");
_Static_assert(offsetof(siginfo_t, si_pid) == 16, "siginfo_t.si_pid offset");
_Static_assert(offsetof(siginfo_t, si_uid) == 20, "siginfo_t.si_uid offset");
_Static_assert(offsetof(siginfo_t, si_status) == 24, "siginfo_t.si_status offset");
_Static_assert(offsetof(siginfo_t, si_value) == 24, "siginfo_t.si_value offset");
_Static_assert(sizeof(struct epoll_event) == 16, "epoll_event size");
_Static_assert(_Alignof(struct epoll_event) == 8, "epoll_event align");
_Static_assert(offsetof(struct epoll_event, events) == 0, "epoll_event.events offset");
_Static_assert(offsetof(struct epoll_event, data.u64) == 8, "epoll_event.data.u64 offset");
_Static_assert(sizeof(struct signalfd_siginfo) == 128, "signalfd_siginfo size");
_Static_assert(_Alignof(struct signalfd_siginfo) == 8, "signalfd_siginfo align");
_Static_assert(sizeof(struct itimerspec) == 32, "itimerspec size");
_Static_assert(POLLRDHUP == 0x0400, "POLLRDHUP value");
_Static_assert(EPOLLRDHUP == 0x2000, "EPOLLRDHUP value");

void fill_siginfo_chld(siginfo_t *info, pid_t pid, uid_t uid, int status) {
  memset(info, 0, sizeof(*info));
  info->si_signo = SIGCHLD;
  info->si_code = CLD_EXITED;
  info->si_pid = pid;
  info->si_uid = uid;
  info->si_status = status;
}

int check_disposition(sighandler_t handler) {
  switch ((uintptr_t)handler) {
  case (uintptr_t)SIG_DFL:
    return 0;
  case (uintptr_t)SIG_IGN:
    return 1;
  case (uintptr_t)SIG_ERR:
    return -1;
  default:
    return 2;
  }
}

_Bool check_action(int sig, sighandler_t expected) {
  struct sigaction current;
  return sigaction(sig, NULL, &current) == 0 && current.sa_handler == expected;
}

_Bool check_invalid(void) {
  errno = EBUSY;
  return signal(0, SIG_IGN) == SIG_ERR && errno == EINVAL;
}

_Bool check_info(int sig, void (*handler)(int, siginfo_t *, void *)) {
  struct sigaction installed;
  if (sigaction(sig, NULL, &installed))
    return 0;
  if (installed.sa_sigaction != handler || !(installed.sa_flags & SA_SIGINFO))
    return 0;
  if (!(installed.sa_flags & SA_RESTART) || sigismember(&installed.sa_mask, SIGUSR1) != 1)
    return 0;
  errno = EBUSY;
  return raise(sig) == 0 && errno == EBUSY;
}

sighandler_t ignore(int sig) { return signal(sig, SIG_IGN); }

_Bool check_startup(int *err, char **env, clockid_t monotonic, clockid_t realtime) {
  return err == &errno && env == environ && monotonic == CLOCK_MONOTONIC &&
         realtime == CLOCK_REALTIME;
}

_Bool check_clocks(clockid_t boottime, clockid_t realtime_alarm, clockid_t boottime_alarm) {
  return boottime == CLOCK_BOOTTIME && realtime_alarm == CLOCK_REALTIME_ALARM &&
         boottime_alarm == CLOCK_BOOTTIME_ALARM;
}

_Bool check_status(int s, _Bool exited, _Bool signaled, _Bool stopped, _Bool continued, int code,
                   int term, int stop, _Bool core) {
  return WIFEXITED(s) == exited && WIFSIGNALED(s) == signaled && WIFSTOPPED(s) == stopped &&
         WIFCONTINUED(s) == continued && WEXITSTATUS(s) == code && WTERMSIG(s) == term &&
         WSTOPSIG(s) == stop && !!WCOREDUMP(s) == core;
}

mode_t file_type(mode_t mode) {
  if (S_ISREG(mode))
    return S_IFREG;
  if (S_ISDIR(mode))
    return S_IFDIR;
  if (S_ISCHR(mode))
    return S_IFCHR;
  if (S_ISBLK(mode))
    return S_IFBLK;
  if (S_ISFIFO(mode))
    return S_IFIFO;
  if (S_ISLNK(mode))
    return S_IFLNK;
  if (S_ISSOCK(mode))
    return S_IFSOCK;
  return 0;
}

_Bool check_set(fd_set *set, int low, int high) {
  if (FD_ISSET(low, set) || !FD_ISSET(high, set))
    return 0;
  FD_CLR(high, set);
  FD_SET(low, set);
  return 1;
}

void fail(unsigned line, const char *file, size_t len) {
  fprintf(stderr, "%.*s line %u, errno %d\n", (int)len, file, line, errno);
  exit(EXIT_FAILURE);
}

void passed(void) { puts("waffle-libc-abi ok"); }

static _Bool same_times(const struct stat *a, const struct stat *b) {
  return a->st_atim.tv_sec == b->st_atim.tv_sec && a->st_atim.tv_nsec == b->st_atim.tv_nsec &&
         a->st_mtim.tv_sec == b->st_mtim.tv_sec && a->st_mtim.tv_nsec == b->st_mtim.tv_nsec &&
         a->st_ctim.tv_sec == b->st_ctim.tv_sec && a->st_ctim.tv_nsec == b->st_ctim.tv_nsec;
}

_Bool check_file(int fd, const struct stat *rust, off_t position, time_t modified) {
  struct stat c;
  if (fstat(fd, &c) || lseek(fd, 0, SEEK_CUR) != position)
    return 0;
  if (c.st_mtim.tv_sec != modified || !same_times(&c, rust))
    return 0;
  return c.st_mode == rust->st_mode && c.st_size == rust->st_size && c.st_dev == rust->st_dev &&
         c.st_ino == rust->st_ino && c.st_nlink == rust->st_nlink && c.st_rdev == rust->st_rdev;
}

_Bool check_fd(int fd, int flags) { return fcntl(fd, F_GETFD) == flags; }

_Bool check_attributes(const pthread_attr_t *attr, size_t expected) {
  size_t actual;
  return pthread_attr_getstacksize(attr, &actual) == 0 && actual == expected;
}

_Bool check_timeout(int fd, time_t sec, suseconds_t usec) {
  struct timeval actual;
  socklen_t len = sizeof(actual);
  if (getsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &actual, &len))
    return 0;
  return len == sizeof(actual) && actual.tv_sec == sec && actual.tv_usec == usec;
}

_Bool consume(int fd, const unsigned char *expected, size_t len) {
  unsigned char bytes[32];
  if (len > sizeof(bytes))
    return 0;
  if (recv(fd, bytes, len, MSG_DONTWAIT) != (ssize_t)len)
    return 0;
  return !memcmp(bytes, expected, len);
}

// The installed sysroot omits musl's sys/sysmacros.h. Use its matching source revision.
#include "sysmacros.h"

_Bool check_device(dev_t device, unsigned high, unsigned low) {
  return device == makedev(high, low) && major(device) == high && minor(device) == low;
}

_Bool check_cmsg_sizes(size_t len, size_t aligned, unsigned cmsg_len, unsigned cmsg_space) {
  return CMSG_ALIGN(len) == aligned && CMSG_LEN(len) == cmsg_len && CMSG_SPACE(len) == cmsg_space;
}

_Bool check_cmsg_walk(const struct msghdr *msg, const struct cmsghdr *first,
                      const unsigned char *data, const struct cmsghdr *second,
                      const struct cmsghdr *third) {
  struct cmsghdr *c_first = CMSG_FIRSTHDR(msg);
  if (c_first != first)
    return 0;
  if (c_first == NULL)
    return data == NULL && second == NULL && third == NULL;
  if (CMSG_DATA(c_first) != data)
    return 0;
  struct cmsghdr *c_second = CMSG_NXTHDR(msg, c_first);
  if (c_second != second)
    return 0;
  if (c_second == NULL)
    return third == NULL;
  return CMSG_NXTHDR(msg, c_second) == third;
}
