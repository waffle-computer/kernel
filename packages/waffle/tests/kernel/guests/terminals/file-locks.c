/* Locks on files, and FIFOs. The same program runs on Linux: cc file-locks.c && ./a.out DIRECTORY */
#include "test.h"
#include <sys/file.h>
#include <sys/stat.h>

static char path[4096];
static const char *directory = "/tmp";
static const char *at(const char *name) {
  snprintf(path, sizeof path, "%s/%s", directory, name);
  return path;
}

/* Two processes that take turns: each side says one byte when it is done. */
static int there[2], back[2];
static void say(int fd) { if (write(fd, "x", 1) != 1) _exit(9); }
static void hear(int fd) {
  char one;
  if (read(fd, &one, 1) != 1) _exit(9);
}
static pid_t start(void (*child)(int), int fd) {
  fflush(stdout);
  pid_t pid = fork();
  if (pid != 0) return pid;
  failed = 0;
  child(fd);
  fflush(stdout);
  _exit(failed != 0);
}
static void ended(pid_t pid, int wanted) {
  int status = -1;
  IS(waitpid(pid, &status, 0), pid);
  if (wanted >= 0) IS(status, wanted);
}

static int lock(int fd, int command, int type, long start, long length) {
  struct flock range = {.l_type = type, .l_whence = SEEK_SET, .l_start = start, .l_len = length};
  return fcntl(fd, command, &range);
}
/* Who is in the way of a lock, or 0. */
static struct flock found;
static pid_t owner(int fd, int type, long start, long length) {
  found = (struct flock){.l_type = type, .l_whence = SEEK_SET, .l_start = start, .l_len = length};
  if (fcntl(fd, F_GETLK, &found) < 0) return -1;
  return found.l_type == F_UNLCK ? 0 : found.l_pid;
}

static void other_process(int fd) {
  pid_t parent = getppid();
  /* The parent has 0 to 9 for writing and 20 to 29 for reading. */
  FAILS(lock(fd, F_SETLK, F_RDLCK, 5, 1), EAGAIN);
  FAILS(lock(fd, F_SETLK, F_WRLCK, 25, 1), EAGAIN);
  IS(lock(fd, F_SETLK, F_RDLCK, 25, 1), 0);
  IS(lock(fd, F_SETLK, F_WRLCK, 10, 10), 0);
  IS(owner(fd, F_WRLCK, 0, 0), parent);
  IS(found.l_start, 0);
  IS(found.l_len, 10);
  IS(found.l_type, F_WRLCK);
  IS(owner(fd, F_RDLCK, 20, 5), 0);
  say(back[1]);
  hear(there[0]);
  /* The parent gave back 4 and 5, so there are two locks where one was. */
  IS(lock(fd, F_SETLK, F_WRLCK, 4, 2), 0);
  FAILS(lock(fd, F_SETLK, F_WRLCK, 3, 1), EAGAIN);
  FAILS(lock(fd, F_SETLK, F_WRLCK, 6, 1), EAGAIN);
  say(back[1]);
  hear(there[0]);
  /* It has closed another descriptor of the file, and with it all its locks. */
  IS(owner(fd, F_WRLCK, 0, 0), 0);
  IS(lock(fd, F_SETLK, F_WRLCK, 0, 0), 0);
}
static void records(void) {
  int fd = open(at("records"), O_RDWR | O_CREAT | O_TRUNC, 0600);
  IS(lock(fd, F_SETLK, F_WRLCK, 0, 10), 0);
  IS(lock(fd, F_SETLK, F_RDLCK, 20, 10), 0);
  /* Its own locks are never in its way. */
  IS(lock(fd, F_SETLK, F_WRLCK, 0, 5), 0);
  IS(owner(fd, F_WRLCK, 0, 0), 0);
  FAILS(lock(fd, F_SETLK, F_WRLCK, -1, 1), EINVAL);
  pid_t child = start(other_process, fd);
  hear(back[0]);
  IS(owner(fd, F_WRLCK, 10, 1), child);
  IS(lock(fd, F_SETLK, F_UNLCK, 4, 2), 0);
  say(there[1]);
  hear(back[0]);
  close(open(at("records"), O_RDONLY));
  say(there[1]);
  ended(child, 0);
  IS(lock(fd, F_SETLK, F_WRLCK, 0, 0), 0);
  close(fd);
}

static double waited;
static void wait_for_lock(int fd) {
  double began = now();
  say(back[1]);
  IS(lock(fd, F_SETLKW, F_WRLCK, 0, 1), 0);
  waited = now() - began;
  IS(waited > 40, 1);
}
static void waiting(void) {
  int fd = open(at("waiting"), O_RDWR | O_CREAT | O_TRUNC, 0600);
  /* It ends when the lock is given back, when the file is closed and when the process that has it is killed. */
  IS(lock(fd, F_SETLK, F_WRLCK, 0, 1), 0);
  pid_t child = start(wait_for_lock, fd);
  hear(back[0]);
  rest(60);
  IS(lock(fd, F_SETLK, F_UNLCK, 0, 1), 0);
  ended(child, 0);
  IS(lock(fd, F_SETLK, F_WRLCK, 0, 1), 0);
  child = start(wait_for_lock, fd);
  hear(back[0]);
  rest(60);
  close(open(at("waiting"), O_RDONLY));
  ended(child, 0);
  fflush(stdout);
  pid_t holder = fork();
  if (holder == 0) {
    lock(fd, F_SETLK, F_WRLCK, 0, 1);
    say(back[1]);
    for (;;) pause();
  }
  hear(back[0]);
  child = start(wait_for_lock, fd);
  hear(back[0]);
  rest(60);
  kill(holder, SIGKILL);
  ended(holder, SIGKILL);
  ended(child, 0);
  close(fd);
}

static void on_signal(int signal) { (void)signal; }
static void wait_and_stop(int fd) {
  struct sigaction action = {.sa_handler = on_signal};
  sigaction(SIGUSR1, &action, 0);
  say(back[1]);
  FAILS(lock(fd, F_SETLKW, F_WRLCK, 0, 1), EINTR);
}
static void take_second_then_first(int fd) {
  IS(lock(fd, F_SETLK, F_WRLCK, 1, 1), 0);
  say(back[1]);
  /* The parent waits for the second byte by now. Two that wait for each other would never go on. */
  rest(80);
  FAILS(lock(fd, F_SETLKW, F_WRLCK, 0, 1), EDEADLK);
}
static void ends_of_a_wait(void) {
  int fd = open(at("ends"), O_RDWR | O_CREAT | O_TRUNC, 0600);
  IS(lock(fd, F_SETLK, F_WRLCK, 0, 1), 0);
  pid_t child = start(wait_and_stop, fd);
  hear(back[0]);
  rest(60);
  kill(child, SIGUSR1);
  ended(child, 0);
  child = start(take_second_then_first, fd);
  hear(back[0]);
  IS(lock(fd, F_SETLKW, F_WRLCK, 1, 1), 0);
  ended(child, 0);
  close(fd);
}

static void whole_file_child(int fd) {
  /* The same open file, so it has the lock too. Another one of the same file does not. */
  IS(flock(fd, LOCK_EX | LOCK_NB), 0);
  int other = open(at("whole"), O_RDONLY);
  FAILS(flock(other, LOCK_SH | LOCK_NB), EAGAIN);
  say(back[1]);
  IS(flock(other, LOCK_SH), 0);
  IS(flock(other, LOCK_UN), 0);
}
static void whole_files(void) {
  int fd = open(at("whole"), O_RDWR | O_CREAT | O_TRUNC, 0600);
  int second = open(at("whole"), O_RDWR);
  IS(flock(fd, LOCK_SH), 0);
  IS(flock(second, LOCK_SH | LOCK_NB), 0);
  FAILS(flock(fd, LOCK_EX | LOCK_NB), EAGAIN);
  IS(flock(second, LOCK_UN), 0);
  IS(flock(fd, LOCK_EX | LOCK_NB), 0);
  FAILS(flock(fd, 0), EINVAL);
  /* The two families do not see each other. */
  IS(lock(second, F_SETLK, F_WRLCK, 0, 0), 0);
  pid_t child = start(whole_file_child, fd);
  hear(back[0]);
  rest(30);
  /* The child still has the open file, so closing it here changes nothing. */
  close(fd);
  rest(30);
  IS(flock(second, LOCK_EX | LOCK_NB), -1);
  kill(child, 0);
  fd = open(at("whole"), O_RDWR);
  FAILS(flock(fd, LOCK_SH | LOCK_NB), EAGAIN);
  kill(child, SIGKILL);
  ended(child, SIGKILL);
  IS(flock(fd, LOCK_EX | LOCK_NB), 0);
  close(second);
  close(fd);
}

/* Opens one end and says how long that took. */
static void open_late(int flags) {
  rest(60);
  int fd = open(at("pipe"), flags);
  IS(fd >= 0, 1);
  if (flags == O_WRONLY) IS(write(fd, "from the other", 14), 14);
  else {
    char text[32];
    IS(read(fd, text, sizeof text), 5);
    IS(memcmp(text, "hello", 5), 0);
  }
  close(fd);
}
static void fifos(void) {
  char text[32];
  unlink(at("pipe"));
  IS(mkfifo(at("pipe"), 0640), 0);
  FAILS(mkfifo(at("pipe"), 0640), EEXIST);
  FAILS(mkfifo(at("nowhere/pipe"), 0640), ENOENT);
  struct stat info;
  IS(stat(at("pipe"), &info), 0);
  IS(S_ISFIFO(info.st_mode), 1);
  IS(info.st_mode & 0777, 0640);
  /* Opening waits until somebody has the other end open. */
  double began = now();
  pid_t child = start(open_late, O_WRONLY);
  int fd = open(at("pipe"), O_RDONLY);
  IS(now() - began > 40, 1);
  IS(read(fd, text, sizeof text), 14);
  IS(read(fd, text, sizeof text), 0);
  ended(child, 0);
  close(fd);
  began = now();
  child = start(open_late, O_RDONLY);
  fd = open(at("pipe"), O_WRONLY);
  IS(now() - began > 40, 1);
  IS(write(fd, "hello", 5), 5);
  close(fd);
  ended(child, 0);
  /* Without waiting. */
  FAILS(open(at("pipe"), O_WRONLY | O_NONBLOCK), ENXIO);
  int in = open(at("pipe"), O_RDONLY | O_NONBLOCK);
  IS(in >= 0, 1);
  IS(read(in, text, sizeof text), 0);
  IS(readable(in, 0), 0);
  int out = open(at("pipe"), O_WRONLY | O_NONBLOCK);
  IS(out >= 0, 1);
  FAILS(read(in, text, sizeof text), EAGAIN);
  IS(write(out, "abc", 3), 3);
  IS(readable(in, 1000), POLLIN);
  close(out);
  IS(readable(in, 1000), POLLIN | POLLHUP);
  IS(read(in, text, sizeof text), 3);
  IS(readable(in, 1000), POLLHUP);
  /* A new writer, and it goes on. */
  out = open(at("pipe"), O_WRONLY);
  IS(readable(in, 0), 0);
  IS(write(out, "abc", 3), 3);
  close(out);
  /* What nobody has read is gone when nobody has it open. */
  close(in);
  int both = open(at("pipe"), O_RDWR | O_NONBLOCK);
  IS(both >= 0, 1);
  FAILS(read(both, text, sizeof text), EAGAIN);
  IS(write(both, "me", 2), 2);
  IS(read(both, text, sizeof text), 2);
  close(both);
  FAILS(lseek(open(at("pipe"), O_RDWR), 0, SEEK_CUR), ESPIPE);
}
static void open_and_stop(int flags) {
  struct sigaction action = {.sa_handler = on_signal};
  sigaction(SIGUSR1, &action, 0);
  int before = dup(0);
  close(before);
  say(back[1]);
  FAILS(open(at("lonely"), flags), EINTR);
  /* The descriptor that was made for it is free again. */
  IS(dup(0), before);
}
static void open_that_ends(void) {
  unlink(at("lonely"));
  IS(mkfifo(at("lonely"), 0600), 0);
  pid_t child = start(open_and_stop, O_RDONLY);
  hear(back[0]);
  rest(60);
  kill(child, SIGUSR1);
  ended(child, 0);
  /* A reader that was killed while it waited is not there for a writer. */
  fflush(stdout);
  child = fork();
  if (child == 0) {
    say(back[1]);
    open(at("lonely"), O_RDONLY);
    _exit(1);
  }
  hear(back[0]);
  rest(60);
  kill(child, SIGKILL);
  ended(child, SIGKILL);
  FAILS(open(at("lonely"), O_WRONLY | O_NONBLOCK), ENXIO);
}

int main(int argc, char **argv) {
  if (argc > 1) directory = argv[1];
  signal(SIGPIPE, SIG_IGN);
  if (pipe(there) || pipe(back)) return perror("pipe"), 1;
  records();
  waiting();
  ends_of_a_wait();
  whole_files();
  fifos();
  open_that_ends();
  return finish("file-locks");
}
