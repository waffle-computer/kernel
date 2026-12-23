/* Seals: what nobody can do to a memory file any more, whoever has it. */
#define _GNU_SOURCE
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <sys/mman.h>
#include <sys/uio.h>

#include "other.h"
/* `<pthread.h>` is here only so that it gets a memory that others can map, and `fork(` because the runner looks for it. */
#define SELF "/tests/shared-memory/seals"
#define BYTES 100

static int sealed(int seals) {
  int fd = memfd_create("sealed", MFD_CLOEXEC | MFD_ALLOW_SEALING);
  MUST(fd >= 0 && ftruncate(fd, BYTES) == 0);
  MUST(fcntl(fd, F_ADD_SEALS, seals) == 0);
  return fd;
}
static const char *seal(int fd, int seals) { return outcome(fcntl(fd, F_ADD_SEALS, seals) == 0); }
static const char *resize(int fd, off_t bytes) { return outcome(ftruncate(fd, bytes) == 0); }
static const char *map_for(int fd, int prot, int flags) {
  void *at = mmap(NULL, page_bytes(), prot, flags, fd, 0);
  const char *text = outcome(at != MAP_FAILED);
  if (at != MAP_FAILED) munmap(at, page_bytes());
  return text;
}

static void size(void) {
  int fd = sealed(F_SEAL_SHRINK);
  printf("no shorter: %s\n", resize(fd, BYTES - 1));
  printf("as long: %s\n", resize(fd, BYTES));
  printf("longer: %s\n", resize(fd, BYTES * 2));
  fd = sealed(F_SEAL_GROW);
  printf("no longer: %s\n", resize(fd, BYTES + 1));
  printf("as long: %s\n", resize(fd, BYTES));
  printf("shorter: %s\n", resize(fd, BYTES - 10));
  printf("a write inside: %s\n", outcome(pwrite(fd, "0123456789", 10, BYTES - 20) == 10));
  printf("a write across the end: %s\n", outcome(pwrite(fd, "0123456789", 10, BYTES - 15) >= 0));
  printf("a write behind it: %s\n", outcome(pwrite(fd, "0123456789", 10, BYTES) >= 0));
  struct iovec two[] = {{"01234", 5}, {"56789", 5}};
  MUST(lseek(fd, BYTES - 20, SEEK_SET) == BYTES - 20);
  printf("two pieces inside: %s\n", outcome(writev(fd, two, 2) == 10));
}

static void contents(int seals) {
  int fd = sealed(seals);
  printf("write: %s, ", outcome(write(fd, "x", 1) == 1));
  printf("pwrite: %s\n", outcome(pwrite(fd, "x", 1, 0) == 1));
  /* Only the other two seals are about the size. */
  printf("shorter: %s\n", resize(fd, BYTES - 1));
  printf("longer: %s\n", resize(fd, BYTES * 2));
  printf("shared, for writing: %s\n", map_for(fd, PROT_READ | PROT_WRITE, MAP_SHARED));
  printf("shared, for reading: %s\n", map_for(fd, PROT_READ, MAP_SHARED));
  printf("private, for writing: %s\n", map_for(fd, PROT_READ | PROT_WRITE, MAP_PRIVATE));
}
static void write_seal(void) { contents(F_SEAL_WRITE); }
static void future_write(void) { contents(F_SEAL_FUTURE_WRITE); }

/* Who has the file mapped already goes on writing. */
static void future_keeps(void) {
  int fd = memory_file(1);
  char *old = SHARED(fd, 1);
  printf("beside a mapping: %s\n", seal(fd, F_SEAL_FUTURE_WRITE));
  memcpy(old, "still", 5);
  printf("through the old mapping: %s\n", bytes_at(fd, 0, 5));
  printf("write: %s\n", outcome(pwrite(fd, "x", 1, 0) == 1));
  printf("a new mapping: %s\n", map_for(fd, PROT_READ | PROT_WRITE, MAP_SHARED));
}

static void rules(void) {
  int fd = sealed(F_SEAL_GROW);
  char path[40];
  snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
  int reader = open(path, O_RDONLY), writer = open(path, O_RDWR);
  MUST(reader >= 0 && writer >= 0);
  printf("add through one for reading: %s\n", seal(reader, F_SEAL_SHRINK));
  printf("add through another for writing: %s\n", seal(writer, F_SEAL_SHRINK));
  int both = F_SEAL_GROW | F_SEAL_SHRINK;
  printf("all of them have both: %d%d%d\n", fcntl(fd, F_GET_SEALS) == both,
         fcntl(reader, F_GET_SEALS) == both, fcntl(writer, F_GET_SEALS) == both);
  printf("one that nobody knows: %s\n", seal(fd, 0x400));
  printf("none: %s\n", seal(fd, 0));
  printf("the last one: %s\n", seal(fd, F_SEAL_SEAL));
  printf("one more: %s, the same: %s, none: %s\n", seal(fd, F_SEAL_WRITE), seal(fd, F_SEAL_GROW),
         seal(fd, 0));
}

static void elsewhere(void) {
  int ends[2], named = shm_open("/sealed", O_RDWR | O_CREAT | O_EXCL, 0600);
  int stored = open("/work/stored", O_RDWR | O_CREAT, 0600);
  MUST(pipe(ends) == 0 && named >= 0 && stored >= 0);
  /* Linux says that a file with a name in memory is sealed against seals. */
  printf("a file in /dev/shm: %d, ", fcntl(named, F_GET_SEALS) == F_SEAL_SEAL);
  printf("%s\n", seal(named, F_SEAL_GROW));
  /* Why depends on the disk: some folders of Linux are in memory too. */
  printf("a file in a folder: %d\n", fcntl(stored, F_ADD_SEALS, F_SEAL_GROW) < 0);
  printf("a pipe: %s\n", outcome(fcntl(ends[1], F_GET_SEALS) >= 0));
  MUST(shm_unlink("/sealed") == 0);
}

static void busy(void) {
  int fd = memory_file(1);
  char *mapped = SHARED(fd, 1);
  printf("beside a mapping for writing: %s\n", seal(fd, F_SEAL_WRITE));
  printf("together with another: %s\n", seal(fd, F_SEAL_WRITE | F_SEAL_GROW));
  printf("neither is there: %d\n", fcntl(fd, F_GET_SEALS) == 0);
  printf("others are possible: %s\n", seal(fd, F_SEAL_SHRINK));
  MUST(munmap(mapped, page_bytes()) == 0);
  MAP(page_bytes(), PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
  printf("beside a private one: %s\n", seal(fd, F_SEAL_WRITE));
}

/* Another process has it mapped, and stops having it in one of four ways. */
enum way { UNMAPS, EXITS, IS_KILLED, RUNS_ANOTHER };
struct holder {
  int fd;
  enum way way;
};
static int holds(struct other me, void *with) {
  struct holder *holder = with;
  char *mapped = SHARED(holder->fd, 1);
  mapped[0] = 'h';
  tell(me.out);
  hear(me.in);
  if (holder->way == EXITS) return 0;
  if (holder->way == RUNS_ANOTHER) {
    /* The pipe to the parent goes with it, and its end says that the other program runs. */
    fcntl(me.out, F_SETFD, FD_CLOEXEC);
    char in[12];
    snprintf(in, sizeof in, "%d", me.in);
    execl(SELF, "seals", "wait", in, (char *)NULL);
    MUST(!"exec came back");
  }
  MUST(munmap(mapped, page_bytes()) == 0);
  tell(me.out);
  hear(me.in);
  return 0;
}
static void other_holds(enum way way) {
  struct holder holder = {memory_file(1), way};
  struct other child = start(holds, &holder);
  char byte;
  hear(child.in);
  printf("while another process has it: %s\n", seal(holder.fd, F_SEAL_WRITE));
  if (way == IS_KILLED) MUST(kill(child.pid, SIGKILL) == 0);
  else tell(child.out);
  if (way == UNMAPS) hear(child.in);
  if (way == RUNS_ANOTHER) MUST(read(child.in, &byte, 1) == 0);
  if (way == EXITS || way == IS_KILLED) printf("child: %s\n", ending(&child));
  printf("afterwards: %s\n", seal(holder.fd, F_SEAL_WRITE));
  printf("what it wrote: %s\n", bytes_at(holder.fd, 0, 1));
  if (child.pid == 0) return;
  tell(child.out);
  printf("child: %s\n", ending(&child));
}
static void unmaps(void) { other_holds(UNMAPS); }
static void exits(void) { other_holds(EXITS); }
static void is_killed(void) { other_holds(IS_KILLED); }
static void runs_another(void) { other_holds(RUNS_ANOTHER); }

int main(int argc, char **argv) {
  static const struct scene scenes[] = {
      {"size", size},         {"write", write_seal},  {"future", future_write},
      {"keeps", future_keeps}, {"rules", rules},      {"elsewhere", elsewhere},
      {"busy", busy},         {"unmaps", unmaps},     {"exits", exits},
      {"killed", is_killed},  {"exec", runs_another},
  };
  if (argc == 3 && strcmp(argv[1], "wait") == 0) {
    hear(atoi(argv[2]));
    return 0;
  }
  return PLAY(scenes, argc, argv);
}
