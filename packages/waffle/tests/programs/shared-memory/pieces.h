/* What the programs of this folder share: names of errors, steps that must work, and scenes. */
#pragma once
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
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

/* A new one with this name. A case that failed may have left one, because nobody empties the folder between cases. */
static inline int named_file(const char *name) {
  shm_unlink(name);
  int fd = shm_open(name, O_RDWR | O_CREAT | O_EXCL, 0600);
  MUST(fd >= 0);
  return fd;
}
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
