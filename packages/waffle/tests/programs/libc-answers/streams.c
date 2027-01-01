/* Streams that a parent and its child share: pipes, files and a terminal. One topic for each run. */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

enum { PIECE = 4096, PIECES = 60, WRITERS = 3 };

static long must(long result, const char *what) {
  if (result >= 0) return result;
  perror(what);
  _exit(98);
}
static int ended(pid_t child) {
  int status;
  must(waitpid(child, &status, 0), "waitpid");
  return WEXITSTATUS(status);
}

/* Each writes only its own letter, in portions of other sizes than the buffer. */
static void write_letter(FILE *out, char letter) {
  char portion[997];
  memset(portion, letter, sizeof portion);
  for (size_t left = PIECE * PIECES; left > 0;) {
    size_t size = left % 7 == 0 ? 1 : left % 5 == 0 ? sizeof portion : 61;
    if (size > left) size = left;
    if (size == 1) putc(letter, out);
    else if (fwrite(portion, 1, size, out) != size) _exit(97);
    left -= size;
  }
  exit(fclose(out) == 0 ? 0 : 96);
}

/* A pipe takes 4,096 bytes in one piece. So the letter changes only where a piece ends. */
static void writers(void) {
  int ends[2];
  must(pipe(ends), "pipe");
  for (int n = 0; n < WRITERS; n++) {
    if (must(fork(), "fork") > 0) continue;
    close(ends[0]);
    write_letter(fdopen(ends[1], "w"), 'a' + n);
  }
  close(ends[1]);
  FILE *in = fdopen(ends[0], "r");
  long all = 0, run = 0, cut = 0;
  for (int last = EOF, c; (c = getc(in)) != EOF; last = c, all++, run++) {
    if (c == last) continue;
    cut += run % PIECE != 0;
    run = 0;
  }
  int wrong = 0;
  for (int n = 0; n < WRITERS; n++) wrong += ended(-1) != 0;
  printf("pieces: %ld, cut: %ld, failed writers: %d\n", all / PIECE, cut, wrong);
}

/* What waits in the buffer is copied with the process, so both write it. Nothing goes out before. */
static void order(void) {
  printf("before\n");
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    printf("the child\n");
    exit(0);
  }
  ended(child);
  printf("the parent\n");
}

/* With fflush before fork each line comes once, in order. */
static void flushed(void) {
  for (int round = 0; round < 3; round++) {
    printf("round %d: the parent, ", round);
    fflush(stdout);
    pid_t child = must(fork(), "fork");
    if (child == 0) {
      printf("the child, ");
      exit(0);
    }
    ended(child);
    printf("the end\n");
  }
}

/* The input that a stream read ahead: a pipe's stays in the stream, and a file goes back to it, so that a child reads on. */
static void unread(const char *from) {
  char line[100];
  if (fgets(line, sizeof line, stdin) == NULL) exit(95);
  printf("%s, one: %s", from, line);
  int result = fflush(NULL);
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    execlp("cat", "cat", (char *)NULL);
    _exit(94);
  }
  ended(child);
  printf("fflush(NULL): %d\n", result);
  if (fgets(line, sizeof line, stdin) == NULL) strcpy(line, "nothing\n");
  printf("then here: %s", line);
}

/* A question without a newline, and a line that waits for its newline. */
static void prompt(int is_flushed) {
  char name[100];
  printf("a line\nName? ");
  if (is_flushed) fflush(stdout);
  if (fgets(name, sizeof name, stdin) == NULL) exit(95);
  printf("Hello %s", name);
}

int main(int count, char **words) {
  const char *topic = count > 1 ? words[1] : "";
  if (strcmp(topic, "writers") == 0) writers();
  else if (strcmp(topic, "order") == 0) order();
  else if (strcmp(topic, "flushed") == 0) flushed();
  else if (strcmp(topic, "unread") == 0) unread(words[2]);
  else if (strcmp(topic, "prompt") == 0) prompt(count > 2);
  else return 2;
  return 0;
}
