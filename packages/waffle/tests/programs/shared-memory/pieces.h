/* What the programs of this folder share: names of errors, steps that must work, and a second process that answers. */
#pragma once
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <unistd.h>

#define FAILED 9
#define PIECE(count) ((count) * page_bytes())

/* 4 KiB on Linux and 64 KiB in WebAssembly, so nothing here prints it. */
static inline size_t page_bytes(void) { return (size_t)sysconf(_SC_PAGESIZE); }

/* The words for an errno differ between C libraries. */
static inline const char *error_name(int error) {
  static const struct {
    int error;
    const char *name;
  } names[] = {
      {0, "ok"},           {EACCES, "EACCES"}, {EAGAIN, "EAGAIN"}, {EBADF, "EBADF"},
      {EBUSY, "EBUSY"},    {EEXIST, "EEXIST"}, {EFAULT, "EFAULT"}, {EINVAL, "EINVAL"},
      {ENODEV, "ENODEV"},  {ENOENT, "ENOENT"}, {ENOMEM, "ENOMEM"}, {EPERM, "EPERM"},
      {ENFILE, "ENFILE"},  {EMFILE, "EMFILE"}, {ENOSYS, "ENOSYS"}, {ENOTSUP, "ENOTSUP"},
      {EOWNERDEAD, "EOWNERDEAD"},
      {ETIMEDOUT, "ETIMEDOUT"},
      {ENAMETOOLONG, "ENAMETOOLONG"},
  };
  for (size_t i = 0; i < sizeof names / sizeof *names; i++)
    if (names[i].error == error) return names[i].name;
  return "another error";
}
/* "ok", or why the last call failed. `worked` says whether it did. */
static inline const char *outcome(int worked) { return error_name(worked ? 0 : errno); }

/* A step that the case only needs. Without it, nothing that follows would mean anything. */
#define MUST(step)                                                                                 \
  do {                                                                                             \
    if (step) break;                                                                               \
    printf("%s:%d: %s: %s\n", __FILE_NAME__, __LINE__, #step, error_name(errno));                  \
    fflush(stdout);                                                                                \
    _exit(FAILED);                                                                                 \
  } while (0)

/* A mapping that must work. */
#define MAP(length, prot, flags, fd, offset)                                                       \
  ({                                                                                               \
    char *mapped = mmap(NULL, length, prot, flags, fd, offset);                                    \
    MUST(mapped != MAP_FAILED);                                                                    \
    mapped;                                                                                        \
  })
#define SHARED(fd, pages) MAP(PIECE(pages), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0)

/* A memory file with room for so many pages. */
static inline int memory_file(size_t pages) {
  int fd = memfd_create("case", MFD_CLOEXEC | MFD_ALLOW_SEALING);
  MUST(fd >= 0);
  MUST(ftruncate(fd, (off_t)PIECE(pages)) == 0);
  return fd;
}
/* What the file has at this place, through `pread`. A dot stands for a zero. The last four answers stay. */
static inline const char *bytes_at(int fd, size_t place, size_t count) {
  static char texts[4][64];
  static int turn;
  char *text = texts[turn++ % 4];
  MUST(count < sizeof texts[0]);
  ssize_t got = pread(fd, text, count, (off_t)place);
  MUST(got >= 0);
  text[got] = 0;
  for (ssize_t i = 0; i < got; i++)
    if (text[i] == 0) text[i] = '.';
  return text;
}

/* A second process, which hears from the first through one pipe and answers through another. */
struct other {
  pid_t pid;
  int in;
  int out;
};
static inline void tell(int fd) { MUST(write(fd, "!", 1) == 1); }
static inline void hear(int fd) {
  char byte;
  ssize_t got;
  do got = read(fd, &byte, 1);
  while (got < 0 && errno == EINTR);
  /* The other side ended before it got this far. It has said why. */
  if (got != 1) _exit(FAILED);
}
/* `work` gets the ends of the child, and what it returns is the child's status. */
static inline struct other start(int (*work)(struct other me, void *with), void *with) {
  int down[2], up[2];
  MUST(pipe(down) == 0 && pipe(up) == 0);
  fflush(stdout);
  pid_t pid = fork();
  MUST(pid >= 0);
  if (pid > 0) {
    close(down[0]);
    close(up[1]);
    return (struct other){.pid = pid, .in = up[0], .out = down[1]};
  }
  close(down[1]);
  close(up[0]);
  int status = work((struct other){.pid = getppid(), .in = down[0], .out = up[1]}, with);
  fflush(stdout);
  _exit(status);
}
/* Collects the child, and says how it ended. */
static inline const char *ending(struct other *child) {
  static char text[32];
  int status;
  pid_t got;
  do got = waitpid(child->pid, &status, 0);
  while (got < 0 && errno == EINTR);
  MUST(got == child->pid);
  child->pid = 0;
  close(child->in);
  close(child->out);
  if (WIFSIGNALED(status)) snprintf(text, sizeof text, "signal %d", WTERMSIG(status));
  else snprintf(text, sizeof text, "status %d", WEXITSTATUS(status));
  return text;
}

/* One program has many small scenes, and gets the name of one. */
struct scene {
  const char *name;
  void (*play)(void);
};
static inline int play(const struct scene *scenes, size_t count, int argc, char **argv) {
  for (size_t i = 0; i < count; i++) {
    if (argc < 2 || strcmp(scenes[i].name, argv[1]) != 0) continue;
    scenes[i].play();
    return fflush(stdout) == 0 ? 0 : FAILED;
  }
  fprintf(stderr, "no such scene\n");
  return FAILED;
}
#define PLAY(scenes, argc, argv) play(scenes, sizeof(scenes) / sizeof *(scenes), argc, argv)
