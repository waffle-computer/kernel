/*
 * Processes that lock when they are told to. A is the program itself, and B, C and D are its children. Each has the file
 * `f` and the folder `d` open for itself. A program starts them with `start(B, checked(fork()))`.
 */
#include "common.h"
#include <sys/file.h>

/* The C library has no locks of a description yet, so they go straight to the call in docs/host-abi.md. */
#ifndef F_OFD_SETLK
enum { F_OFD_GETLK = 36, F_OFD_SETLK, F_OFD_SETLKW, FIRST_OF_CALL = 3 };
struct found {
  int32_t type, pid;
  int64_t start, length;
};
__attribute__((import_module("runtime_fs"), import_name("fd_lock"))) extern int32_t fd_lock(
    uint32_t, uint32_t, uint32_t, uint32_t, int64_t, int64_t, void *);
static int lock_call(int fd, int how, struct flock *lock) {
  if (how < F_OFD_GETLK || how > F_OFD_SETLKW) return fcntl(fd, how, lock);
  struct found found = {0};
  errno = fd_lock(fd, how - F_OFD_GETLK + FIRST_OF_CALL, lock->l_type, lock->l_whence, lock->l_start, lock->l_len, &found);
  if (errno != 0) return -1;
  if (how != F_OFD_GETLK) return 0;
  lock->l_type = found.type;
  if (found.type == F_UNLCK) return 0;
  lock->l_whence = SEEK_SET;
  lock->l_pid = found.pid;
  lock->l_start = found.start;
  lock->l_len = found.length;
  return 0;
}
#else
static int lock_call(int fd, int how, struct flock *lock) { return fcntl(fd, how, lock); }
#endif

enum { A, B, C, D, PEERS };
enum act { FLOCK, RECORD, PROBE, OPEN, CLOSE, STORM, LEAVE };
/* Which descriptor: a number that they share, or one of their own. */
enum { OWN_FILE = -1, OWN_FOLDER = -2 };
struct order {
  enum act act;
  int fd;
  /* An operation of `flock`, or a command of `fcntl`. */
  int how;
  int type, whence;
  long long start, length;
};
struct answer {
  int error;
  /* What `F_GETLK` finds, or a new descriptor. */
  int type, whence, holder, fd;
  long long start, length;
  char text[40];
};
static struct {
  pid_t pid;
  int orders[2], answers[2];
  struct order asked;
} peers[PEERS];
static int own_file = -1, own_folder = -1;

static struct order flocks(int how) { return (struct order){.act = FLOCK, .fd = OWN_FILE, .how = how}; }
static struct order record(int how, int type, long long start, long long length) {
  return (struct order){RECORD, OWN_FILE, how, type, SEEK_SET, start, length};
}
static struct order on(int fd, struct order order) {
  order.fd = fd;
  return order;
}

/* The three kinds of locks, for what is the same in all of them. */
enum kind { FLOCKS, RECORDS, OWN_RECORDS };
static enum kind kind_of(const char *name) {
  if (name && strcmp(name, "flock") == 0) return FLOCKS;
  return name && strcmp(name, "ofd") == 0 ? OWN_RECORDS : RECORDS;
}
static int whole_file(int type) {
  if (type == F_UNLCK) return LOCK_UN;
  return type == F_RDLCK ? LOCK_SH : LOCK_EX;
}
static struct order takes(enum kind kind, int type, int is_waiting) {
  if (kind == FLOCKS) return flocks(whole_file(type) | (is_waiting ? 0 : LOCK_NB));
  int waits = kind == RECORDS ? F_SETLKW : F_OFD_SETLKW;
  int tries = kind == RECORDS ? F_SETLK : F_OFD_SETLK;
  return record(is_waiting ? waits : tries, type, 0, 0);
}

static const char *type_name(int type) {
  if (type == F_UNLCK) return "unlock";
  return type == F_RDLCK ? "read" : "write";
}
static const char *flock_name(int how) {
  switch (how & ~LOCK_NB) {
    case LOCK_SH: return "share";
    case LOCK_EX: return "exclusive";
    default: return "unlock";
  }
}
static const char *describe(const struct order *order) {
  static char text[80];
  if (order->act == FLOCK) {
    snprintf(text, sizeof text, "%s", flock_name(order->how));
    return text;
  }
  const char *owner = order->how == F_OFD_SETLK || order->how == F_OFD_SETLKW ? "own " : "";
  if (order->start == 0 && order->length == 0) snprintf(text, sizeof text, "%s%s", owner, type_name(order->type));
  else snprintf(text, sizeof text, "%s%s %lld+%lld", owner, type_name(order->type), order->start, order->length);
  return text;
}

static int number_of(int fd) {
  if (fd == OWN_FILE) return own_file;
  return fd == OWN_FOLDER ? own_folder : fd;
}
static int set_record(int fd, int how, int type, long long start, long long length) {
  struct flock lock = {.l_type = type, .l_whence = SEEK_SET, .l_start = start, .l_len = length};
  return lock_call(fd, how, &lock);
}
/* What another process can still get, and gives back at once. */
static void probe(int fd, char *text, size_t size) {
  const char *whole = "free", *records = "free";
  if (flock(fd, LOCK_EX | LOCK_NB) != 0) whole = flock(fd, LOCK_SH | LOCK_NB) == 0 ? "shared" : "held";
  flock(fd, LOCK_UN);
  /* A folder can't be opened for writing, so it has no records for writing either. */
  if (fd == own_folder) {
    snprintf(text, size, "flock %s", whole);
    return;
  }
  if (set_record(fd, F_SETLK, F_WRLCK, 0, 0) != 0)
    records = set_record(fd, F_SETLK, F_RDLCK, 0, 0) == 0 ? "shared" : "held";
  set_record(fd, F_SETLK, F_UNLCK, 0, 0);
  snprintf(text, size, "flock %s, records %s", whole, records);
}

static volatile sig_atomic_t handled;
static void count_signal(int signal) { handled++; }
/* Calls that never wait, while signals come. How many of them ended with EINTR? */
static int storm(int fd) {
  int interrupted = 0;
  sig_atomic_t before = handled;
  for (int round = 0; round < 200 || handled - before < 5; round++) {
    interrupted += flock(fd, LOCK_SH | LOCK_NB) != 0 && errno == EINTR;
    interrupted += flock(fd, LOCK_UN) != 0 && errno == EINTR;
    interrupted += flock(fd, 16) != 0 && errno == EINTR;
    interrupted += set_record(fd, F_SETLKW, F_WRLCK, 0, 0) != 0 && errno == EINTR;
    interrupted += set_record(fd, F_SETLKW, F_UNLCK, 0, 0) != 0 && errno == EINTR;
  }
  return interrupted;
}

static struct answer carry_out(const struct order *order) {
  struct answer answer = {0};
  int fd = number_of(order->fd), result = 0;
  struct flock lock = {
      .l_type = order->type, .l_whence = order->whence, .l_start = order->start, .l_len = order->length};
  switch (order->act) {
    case FLOCK: result = flock(fd, order->how); break;
    case RECORD:
      result = lock_call(fd, order->how, &lock);
      break;
    case PROBE: probe(fd, answer.text, sizeof answer.text); break;
    case OPEN: result = answer.fd = open("f", O_RDWR); break;
    case CLOSE: result = close(fd); break;
    case STORM: answer.fd = storm(fd); break;
    case LEAVE: _exit(0);
  }
  if (result < 0) answer.error = errno;
  answer.type = lock.l_type;
  answer.whence = lock.l_whence;
  answer.holder = lock.l_pid;
  answer.start = lock.l_start;
  answer.length = lock.l_len;
  return answer;
}

static void open_own(void) {
  own_file = need(open("f", O_RDWR), "f");
  own_folder = need(open("d", O_RDONLY | O_DIRECTORY), "d");
}
/*
 * Makes the file and the pipes. What the program opens after this and before `start`, a child shares. The handler is
 * there before the first fork, because a signal may come before the child has done anything.
 */
static void begin_peers(int size) {
  struct sigaction action = {.sa_handler = count_signal};
  need(sigaction(SIGUSR1, &action, NULL), "sigaction");
  int fd = need(open("f", O_RDWR | O_CREAT | O_TRUNC, 0644), "f");
  need(ftruncate(fd, size), "ftruncate");
  close(fd);
  need(mkdir("d", 0755), "d");
  open_own();
  for (int who = B; who < PEERS; who++) {
    need(pipe(peers[who].orders), "pipe");
    need(pipe(peers[who].answers), "pipe");
  }
}
static void drop(int *fd) {
  if (*fd >= 0) close(*fd);
  *fd = -1;
}
static void serve(int who) {
  for (int other = B; other < PEERS; other++) {
    drop(&peers[other].orders[1]);
    drop(&peers[other].answers[0]);
    if (other == who) continue;
    drop(&peers[other].orders[0]);
    drop(&peers[other].answers[1]);
  }
  close(own_file);
  close(own_folder);
  open_own();
  struct order order;
  for (;;) {
    ssize_t count = read(peers[who].orders[0], &order, sizeof order);
    if (count < 0 && errno == EINTR) continue;
    if (count != sizeof order) _exit(0);
    struct answer answer = carry_out(&order);
    while (write(peers[who].answers[1], &answer, sizeof answer) < 0 && errno == EINTR) continue;
  }
}
static void start(int who, pid_t pid) {
  if (pid == 0) serve(who);
  peers[who].pid = pid;
  drop(&peers[who].orders[0]);
  drop(&peers[who].answers[1]);
}

static const char NAMES[] = "ABCD";
static void ask(int who, struct order order) {
  peers[who].asked = order;
  if (who != A) write(peers[who].orders[1], &order, sizeof order);
}
static struct answer answer_of(int who) {
  if (who == A) return carry_out(&peers[A].asked);
  struct answer answer;
  if (!comes(peers[who].answers[0], PATIENCE_MS) ||
      read(peers[who].answers[0], &answer, sizeof answer) != sizeof answer) {
    printf("%c never answers: %s\n", NAMES[who], describe(&peers[who].asked));
    fflush(stdout);
    _exit(97);
  }
  return answer;
}
static const char *word_of(struct answer answer) { return answer.error ? error_name(answer.error) : "ok"; }
static void show(int who, const char *word) {
  printf("%c %s: %s\n", NAMES[who], describe(&peers[who].asked), word);
}
/* A call that is over at once. */
static void now(int who, struct order order) {
  ask(who, order);
  show(who, word_of(answer_of(who)));
}
/* One that has to wait. */
static void later(int who, struct order order) {
  ask(who, order);
  if (comes(peers[who].answers[0], AT_REST_MS)) show(who, word_of(answer_of(who)));
  else show(who, "waits");
}
static void still_waits(int who) {
  show(who, comes(peers[who].answers[0], AT_REST_MS) ? "waits no longer" : "still waits");
}
/* And how it ends. */
static void then(int who) {
  const char *word = word_of(answer_of(who));
  printf("%c then: %s\n", NAMES[who], word);
}
/* Sends signals until the call is over, because one that comes before the call begins ends nothing. */
static void interrupt(int who) {
  for (int waited = 0; waited < PATIENCE_MS && !comes(peers[who].answers[0], 1); waited++)
    send_to(peers[who].pid, SIGUSR1);
  then(who);
}
/* What another process finds. */
static const char *seen(int who, int fd) {
  static char text[40];
  ask(who, (struct order){.act = PROBE, .fd = fd});
  struct answer answer = answer_of(who);
  memcpy(text, answer.text, sizeof text);
  return text;
}
static void leave(int who) {
  write(peers[who].orders[1], &(struct order){.act = LEAVE}, sizeof(struct order));
  printf("%c %s\n", NAMES[who], news_of(peers[who].pid, 0));
  peers[who].pid = 0;
}
/* The first that conflicts with a lock for this range. */
static void look(int who, struct order order) {
  ask(who, order);
  struct answer found = answer_of(who);
  printf("%c looks at %lld+%lld: ", NAMES[who], order.start, order.length);
  if (found.error || found.type == F_UNLCK) {
    puts(found.error ? error_name(found.error) : "free");
    return;
  }
  printf("%s %lld+%lld of ", type_name(found.type), found.start, found.length);
  if (found.holder == getpid()) puts("A");
  for (int other = B; other < PEERS; other++)
    if (peers[other].pid > 0 && found.holder == peers[other].pid) printf("%c\n", NAMES[other]);
  if (found.holder == -1) puts("no process");
}
