// Descriptor inheritance and same-PID exec. The launcher supplies a writable cwd
// and an executable argv[0]. Only host-binding consumes stdin.
#include <fcntl.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>

static const char *executable;
static const char successor[] = "exec-child";
enum { successor_status = 53 };

static void expect_closed(int fd) {
  check(fcntl(fd, F_GETFD) == -1 && errno == EBADF, "expected closed fd");
}

static void exec_child(char **args) {
  check(getpid() == atoi(args[0]), "exec changed PID");
  if (args[1]) {
    expect_closed(atoi(args[2]));
    expect_bytes(atoi(args[1]), "b");
  }
  _exit(successor_status);
}

static void replace_image(int keep, int drop) {
  char pid[32], inherited[32], cloexec[32];
  snprintf(pid, sizeof pid, "%d", (int)getpid());
  snprintf(inherited, sizeof inherited, "%d", keep);
  snprintf(cloexec, sizeof cloexec, "%d", drop);
  char *args[] = {(char *)executable,          (char *)successor, pid,
                  keep < 0 ? NULL : inherited, cloexec,           NULL};
  execv(executable, args);
  check(0, "execv self");
}

static void exec_and_exit(void) {
  pid_t pid = start_child();
  if (!pid)
    replace_image(-1, -1);
  expect_exit(pid, successor_status);
  pid = start_child();
  if (!pid)
    _exit(54);
  expect_exit(pid, 54);
}

static int temporary_file(void) {
  char path[] = "fork-XXXXXX";
  int fd = mkstemp(path);
  check(fd >= 0 && unlink(path) == 0, "create anonymous file");
  return fd;
}

static void fd_table(void) {
  int fd = temporary_file();
  check(pwrite(fd, "abc", 3, 0) == 3, "seed file");
  int hole = dup(fd);
  int alias = dup(fd);
  int drop = dup(fd);
  check(hole >= 0 && alias > hole && drop > alias, "dup aliases");
  check(close(hole) == 0 && fcntl(drop, F_SETFD, FD_CLOEXEC) == 0, "set up table");
  pid_t pid = start_child();
  if (!pid) {
    expect_closed(hole);
    check(fcntl(drop, F_GETFD) == FD_CLOEXEC, "lost CLOEXEC");
    check(fcntl(alias, F_GETFD) == 0 && close(alias) == 0, "close child alias");
    expect_bytes(drop, "a");
    check(fcntl(drop, F_SETFL, O_NONBLOCK) == 0, "set shared status");
    replace_image(fd, drop);
  }
  expect_exit(pid, successor_status);
  check(fcntl(drop, F_GETFD) == FD_CLOEXEC, "parent CLOEXEC");
  int flags = fcntl(alias, F_GETFL);
  check(flags >= 0 && (flags & O_NONBLOCK), "shared status flags");
  expect_bytes(alias, "c");
  expect_eof(fd);
}

static void namespace_case(void) {
  uid_t uid = getuid(), euid = geteuid();
  gid_t gid = getgid(), egid = getegid();
  mode_t old = umask(0027);
  check(mkdir("before", 0700) == 0 && chdir("before") == 0, "enter cwd");
  check(rename("../before", "../after") == 0, "rename cwd");
  pid_t pid = start_child();
  if (!pid) {
    char cwd[4096];
    check(getcwd(cwd, sizeof cwd) != NULL, "child getcwd");
    const char *leaf = strrchr(cwd, '/');
    check(leaf && strcmp(leaf, "/after") == 0, "renamed cwd");
    check(getuid() == uid && geteuid() == euid && getgid() == gid && getegid() == egid,
          "inherited credentials");
    int fd = open("created", O_CREAT | O_EXCL | O_WRONLY, 0666);
    check(fd >= 0 && close(fd) == 0, "create in inherited cwd");
    check(umask(0077) == 0027, "child umask");
    _exit(0);
  }
  check(chdir("..") == 0, "leave cwd");
  expect_exit(pid, 0);
  struct stat st;
  check(stat("after/created", &st) == 0, "file under renamed directory");
  check((st.st_mode & 0777) == 0640 && st.st_uid == euid, "mode and owner");
  check(umask(old) == 0027, "parent umask");
  check(unlink("after/created") == 0 && rmdir("after") == 0, "clean cwd");
}

// The pinned libc exposes POSIX record locks but no F_OFD_SETLK. Test the
// corresponding kernel operation directly on the byte after the POSIX lock.
#ifdef __wasm__
__attribute__((import_module("runtime_fs"), import_name("fd_lock"))) extern int32_t
fd_lock(uint32_t, uint32_t, uint32_t, uint32_t, int64_t, int64_t, void *);
#endif

static int ofd_lock_error(int fd, short type) {
#ifdef __wasm__
  enum { ofd_setlk = 4 }; // docs/host-abi.md, Byte-range locks
  return fd_lock(fd, ofd_setlk, type, SEEK_SET, 1, 1, NULL);
#else
  struct flock range = {.l_type = type, .l_whence = SEEK_SET, .l_start = 1, .l_len = 1};
  return fcntl(fd, F_OFD_SETLK, &range) == 0 ? 0 : errno;
#endif
}

static void locks(void) {
  char path[] = "locked-XXXXXX";
  int fd = mkstemp(path);
  check(fd >= 0, "create lock file");
  int other = open(path, O_RDWR);
  check(other >= 0 && unlink(path) == 0, "open competing description");
  struct flock record = {.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_len = 1};
  check(fcntl(fd, F_SETLK, &record) == 0, "parent record lock");
  check(ofd_lock_error(fd, F_WRLCK) == 0, "parent OFD lock");
  check(flock(fd, LOCK_EX | LOCK_NB) == 0, "parent flock");
  pid_t pid = start_child();
  if (!pid) {
    struct flock conflict = record;
    check(fcntl(fd, F_GETLK, &conflict) == 0 && conflict.l_type == F_WRLCK &&
              conflict.l_pid == getppid(),
          "parent owns record lock");
    check(fcntl(fd, F_SETLK, &record) == -1 && (errno == EAGAIN || errno == EACCES),
          "record lock must conflict");
    check(ofd_lock_error(other, F_WRLCK) == EAGAIN, "OFD lock must conflict");
    check(ofd_lock_error(fd, F_UNLCK) == 0, "release inherited OFD lock");
    check(flock(other, LOCK_EX | LOCK_NB) == -1 && errno == EWOULDBLOCK,
          "independent description conflicts");
    check(flock(fd, LOCK_UN) == 0, "release inherited flock");
    _exit(0);
  }
  expect_exit(pid, 0);
  check(ofd_lock_error(other, F_WRLCK) == 0, "child released shared OFD lock");
  check(flock(other, LOCK_EX | LOCK_NB) == 0, "child released shared flock");
}

static void inherited_socket(void) {
  int pair[2];
  check(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0, "socketpair");
  pid_t pid = start_child();
  if (!pid) {
    check(close(pair[0]) == 0, "close child peer");
    expect_bytes(pair[1], "request");
    check(write(pair[1], "reply", 5) == 5, "reply on inherited socket");
    _exit(0);
  }
  check(close(pair[1]) == 0, "close parent copy before request");
  check(write(pair[0], "request", 7) == 7, "request on socket");
  expect_bytes(pair[0], "reply");
  expect_eof(pair[0]);
  expect_exit(pid, 0);
}

static void fifo_case(void) {
  check(mkfifo("channel", 0600) == 0, "mkfifo");
  int reader = open("channel", O_RDONLY | O_NONBLOCK);
  check(reader >= 0, "open FIFO reader");
  int writer = open("channel", O_WRONLY | O_NONBLOCK);
  check(writer >= 0 && unlink("channel") == 0, "open FIFO writer");
  check(write(writer, "P", 1) == 1, "parent FIFO write");
  pid_t pid = start_child();
  if (!pid) {
    expect_bytes(reader, "P");
    check(write(writer, "C", 1) == 1, "child FIFO write");
    check(close(writer) == 0, "close child FIFO writer");
    _exit(0);
  }
  check(close(writer) == 0, "close parent FIFO writer");
  expect_exit(pid, 0);
  expect_bytes(reader, "C");
  expect_eof(reader);
}

static void host_binding(void) {
  pid_t pid = start_child();
  if (!pid) {
    int fresh[2];
    check(pipe(fresh) == 0 && fresh[0] > STDERR_FILENO && fresh[1] > STDERR_FILENO,
          "fresh fds overlap stdio");
    check(write(fresh[1], "new", 3) == 3, "fresh pipe write");
    expect_bytes(STDIN_FILENO, "bound");
    expect_eof(STDIN_FILENO);
    expect_bytes(fresh[0], "new");
    _exit(0);
  }
  check(close(STDIN_FILENO) == 0, "close parent binding");
  expect_exit(pid, 0);
}
