// popen and pclose through the kernel's spawn, pipes and waits. The runtime has no shell, so the
// test also installs this program as /bin/sh: run as "sh -c COMMAND", it runs the three commands
// the parent uses (echo, cat and exit), as a real shell does on Linux, where the expected output
// comes from.
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

enum { LINE_SIZE = 64, NOT_FOUND = 127 };

static const char echo_prefix[] = "echo ";

static int cat(void) {
  char buffer[LINE_SIZE];
  size_t got;
  while ((got = fread(buffer, 1, sizeof buffer, stdin)) > 0) {
    if (fwrite(buffer, 1, got, stdout) != got)
      return 1;
  }
  return ferror(stdin) ? 1 : 0;
}

static int shell(const char *command) {
  int code;
  if (strncmp(command, echo_prefix, sizeof echo_prefix - 1) == 0)
    return puts(command + sizeof echo_prefix - 1) < 0;
  if (strcmp(command, "cat") == 0)
    return cat();
  if (sscanf(command, "exit %d", &code) == 1)
    return code;
  return NOT_FOUND;
}

// Each line reaches stdout before a child can write there.
static void say(const char *format, ...) {
  va_list args;
  va_start(args, format);
  vprintf(format, args);
  va_end(args);
  fflush(stdout);
}

static FILE *open_command(const char *command, const char *mode) {
  FILE *stream = popen(command, mode);
  if (stream)
    return stream;
  say("popen %s %s: %s\n", command, mode, strerror(errno));
  exit(1);
}

static void read_mode(void) {
  char line[LINE_SIZE] = "";
  FILE *in = open_command("echo hello", "r");
  if (fgets(line, sizeof line, in))
    say("popen: %s", line);
  say("pclose: %d\n", pclose(in));
}

static void write_mode(void) {
  FILE *out = open_command("cat", "w");
  fputs("write: to the child\n", out);
  say("write pclose: %d\n", pclose(out));
}

static void exit_status(void) {
  int status = pclose(open_command("exit 3", "r"));
  say("status: exited %d code %d\n", WIFEXITED(status), WEXITSTATUS(status));
}

// Reads the stream to its end, so the child never writes to a closed pipe.
static int drain(FILE *stream) {
  char line[LINE_SIZE];
  int lines = 0;
  while (fgets(line, sizeof line, stream))
    lines++;
  return lines;
}

static void close_on_exec(void) {
  FILE *plain = open_command("echo plain", "r");
  FILE *marked = open_command("echo marked", "re");
  say("cloexec r: %d re: %d\n", fcntl(fileno(plain), F_GETFD) & FD_CLOEXEC,
      fcntl(fileno(marked), F_GETFD) & FD_CLOEXEC);
  say("cloexec lines: %d %d\n", drain(plain), drain(marked));
  say("cloexec pclose: %d %d\n", pclose(plain), pclose(marked));
}

// The second cat must not inherit the first stream's write end: if it did, the first cat would
// never see end of input and pclose(first) would wait for ever.
static void concurrent(void) {
  FILE *first = open_command("cat", "w");
  FILE *second = open_command("cat", "w");
  fputs("first\n", first);
  int first_status = pclose(first);
  fputs("second\n", second);
  int second_status = pclose(second);
  say("concurrent: %d %d\n", first_status, second_status);
}

// With stdin closed, the pipe's read end is fd 0, so the child's dup2 names fd 0 as both source
// and target. It must still clear close-on-exec, or cat starts without stdin and prints nothing.
static void closed_stdin(void) {
  int saved = dup(STDIN_FILENO);
  int probe[2];
  close(STDIN_FILENO);
  if (pipe(probe) == 0) {
    say("stdin reuse: %d\n", probe[0] == STDIN_FILENO);
    close(probe[0]);
    close(probe[1]);
  }
  FILE *out = open_command("cat", "w");
  fputs("stdin: read through fd 0\n", out);
  say("stdin pclose: %d\n", pclose(out));
  if (saved < 0)
    return;
  dup2(saved, STDIN_FILENO);
  close(saved);
}

int main(int argc, char **argv) {
  if (argc == 3 && strcmp(argv[1], "-c") == 0)
    return shell(argv[2]);
  read_mode();
  write_mode();
  exit_status();
  close_on_exec();
  concurrent();
  closed_stdin();
  return 0;
}
