/*
 * One end of a FIFO goes to another process, and this one closes its own copy. The argument is the way it goes, a word
 * for each step: `spawn`, `fork`, `exec`, or `leave`, which is a fork whose parent ends at once.
 */
#include "common.h"
#include <signal.h>

enum { TEXT = 3 };
extern char **environ;

/*
 * What travels with the end: `go` tells what to do next, and `result` is for the answers. Nothing goes through `way`. Each
 * process closes it after its copy of the end, and the last one when it arrives, so it ends when only that one has the end.
 */
struct bag {
  int is_writer, closes_first, end, go, result, way;
};

static void close_bag(const struct bag *bag) {
  close(bag->end);
  close(bag->go);
  close(bag->result);
  close(bag->way);
}
static const char *use(int is_writer, int fd) { return is_writer ? put(fd, "abc") : take(fd); }

/* At the last stop. */
static void arrive(const struct bag *bag) {
  close(bag->way);
  hear(bag->go);
  dprintf(bag->result, "%s\n", use(bag->is_writer, bag->end));
  hear(bag->go);
  if (!bag->closes_first) {
    dprintf(bag->result, "%s\n", use(bag->is_writer, bag->end));
    _exit(0);
  }
  close(bag->end);
  dprintf(bag->result, "closed\n");
  /* It lives on, so the end isn't gone because its process is. */
  hear(bag->go);
  _exit(0);
}

static char self[64];
static char **words_for(char **steps, int count, const struct bag *bag) {
  static char numbers[6][12];
  static char *words[16];
  const int values[6] = {bag->is_writer, bag->closes_first, bag->end, bag->go, bag->result, bag->way};
  int at = 0;
  words[at++] = self;
  for (int each = 0; each < 6; each++) {
    snprintf(numbers[each], sizeof *numbers, "%d", values[each]);
    words[at++] = numbers[each];
  }
  for (int each = 0; each < count; each++) words[at++] = steps[each];
  words[at] = NULL;
  return words;
}
static void end_with(pid_t child) {
  int status = 0;
  while (waitpid(child, &status, 0) < 0 && errno == EINTR) continue;
  _exit(WIFEXITED(status) ? WEXITSTATUS(status) : 97);
}

static void travel(char **steps, int count, const struct bag *bag);
/* Does the first step, and answers the child when there is one. */
static pid_t step(char **steps, int count, const struct bag *bag) {
  const char *how = steps[0];
  if (strcmp(how, "spawn") == 0) {
    pid_t child = -1;
    started(posix_spawn(&child, self, NULL, NULL, words_for(steps + 1, count - 1, bag), environ));
    return child;
  }
  if (strcmp(how, "exec") == 0) {
    execv(self, words_for(steps + 1, count - 1, bag));
    give_up("exec");
  }
  pid_t child = checked(fork());
  if (child == 0) travel(steps + 1, count - 1, bag);
  return child;
}
static void travel(char **steps, int count, const struct bag *bag) {
  if (count == 0) arrive(bag);
  pid_t child = step(steps, count, bag);
  if (strcmp(steps[0], "leave") == 0) _exit(0);
  close_bag(bag);
  end_with(child);
}

static void print_line(const char *who, int fd) {
  char line[64];
  size_t length = 0;
  for (char each; length < sizeof line - 1 && (each = hear(fd)) != 0 && each != '\n';) line[length++] = each;
  line[length] = 0;
  printf("  %s: %s\n", who, line);
}

static void send_end(char **steps, int count, int is_writer, int closes_first) {
  int go[2], result[2], way[2], ends[2];
  mkfifo("fifo", 0600);
  ends[0] = sure(open("fifo", O_RDONLY | O_NONBLOCK | O_CLOEXEC), "open to read");
  ends[1] = sure(open("fifo", O_WRONLY | O_CLOEXEC), "open to write");
  waits(ends[0], 1);
  sure(pipe2(go, O_CLOEXEC), "pipe");
  sure(pipe2(result, O_CLOEXEC), "pipe");
  sure(pipe2(way, O_CLOEXEC), "pipe");
  int kept = ends[!is_writer];
  struct bag bag = {is_writer, closes_first, dup(ends[is_writer]), dup(go[0]), dup(result[1]), dup(way[1])};
  printf("the other one %s, and %s closes first\n", is_writer ? "writes" : "reads", closes_first ? "it" : "this one");
  pid_t child = checked(fork());
  if (child == 0) {
    close(ends[0]);
    close(ends[1]);
    close(go[0]);
    close(go[1]);
    close(result[0]);
    close(result[1]);
    close(way[0]);
    close(way[1]);
    travel(steps, count, &bag);
  }
  close_bag(&bag);
  close(ends[is_writer]);
  close(go[0]);
  close(result[1]);
  close(way[1]);
  if (!is_writer) printf("  here: %s\n", use(1, kept));
  tell(go[1], 'g');
  print_line("there", result[0]);
  if (is_writer) printf("  here: %s\n", use(0, kept));
  /* One that left has closed all it had once its parent hears of it. The others say so through `way`. */
  const char *news = strcmp(steps[0], "leave") == 0 ? news_of(child) : NULL;
  hear(way[0]);
  close(way[0]);
  if (!closes_first) close(kept);
  tell(go[1], 'g');
  print_line("there", result[0]);
  if (closes_first) printf("  here: %s\n", use(!is_writer, kept));
  if (closes_first) close(kept);
  close(go[1]);
  /* The end of this pipe is the end of the last process that has the end. */
  hear(result[0]);
  close(result[0]);
  if (news == NULL) news = news_of(child);
  if (strcmp(news, "exited with 0") != 0) printf("  %s\n", news);
  unlink("fifo");
}

/* An exec closes an end that is close-on-exec, so the close of the parent is the last one while the child still lives. */
static void drop_at_exec(int is_writer) {
  int go[2], ends[2], up[2];
  mkfifo("fifo", 0600);
  ends[0] = sure(open("fifo", O_RDONLY | O_NONBLOCK | O_CLOEXEC), "open to read");
  ends[1] = sure(open("fifo", O_WRONLY | O_CLOEXEC), "open to write");
  sure(pipe2(go, O_CLOEXEC), "pipe");
  sure(pipe2(up, O_CLOEXEC), "pipe");
  int is_here = dup(up[1]);
  pid_t child = checked(fork());
  if (child == 0) {
    dup2(go[0], 0);
    char number[12];
    snprintf(number, sizeof number, "%d", is_here);
    execl(self, self, "stay", number, NULL);
    _exit(99);
  }
  hear(up[0]);
  close(ends[is_writer]);
  printf("%s\n", use(!is_writer, ends[!is_writer]));
  close(ends[!is_writer]);
  close(go[1]);
  printf("%s\n", news_of(child));
  unlink("fifo");
}

/* A child that closes its copies takes nothing from its parent. */
static void close_in_child(void) {
  mkfifo("fifo", 0600);
  int reader = sure(open("fifo", O_RDONLY | O_NONBLOCK), "open to read");
  int writer = sure(open("fifo", O_WRONLY), "open to write");
  pid_t child = checked(fork());
  if (child == 0) {
    close(reader);
    close(writer);
    _exit(0);
  }
  printf("%s\n", news_of(child));
  printf("nothing yet: %s\n", take(reader));
  printf("written: %s\n", put(writer, "still"));
  printf("read: %s\n", take(reader));
  close(writer);
  printf("at the end: %s\n", take(reader));
  unlink("fifo");
}

int main(int count, char **args) {
  begin();
  signal(SIGPIPE, SIG_IGN);
  strcpy(self, path_of(args[0]));
  if (count == 3 && strcmp(args[1], "stay") == 0) {
    tell(atoi(args[2]), 'h');
    hear(0);
    return 0;
  }
  if (args[1][0] == '0' || args[1][0] == '1') {
    struct bag bag = {atoi(args[1]), atoi(args[2]), atoi(args[3]),
                      atoi(args[4]), atoi(args[5]), atoi(args[6])};
    travel(args + 7, count - 7, &bag);
  }
  if (strcmp(args[1], "close-on-exec") == 0) {
    drop_at_exec(1);
    drop_at_exec(0);
    return 0;
  }
  if (strcmp(args[1], "close-in-child") == 0) {
    close_in_child();
    return 0;
  }
  for (int way = 0; way < 4; way++) send_end(args + 1, count - 1, way < 2, way % 2 == 0);
  return 0;
}
