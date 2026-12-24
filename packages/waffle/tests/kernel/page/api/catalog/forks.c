/* A program with a child that has a child too. All write to one pipe, and the parent says what it read and how its child ended. */
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

#define CHILD_EXIT 3
#define MOST 16

/* `with_child` says whether it has a child of its own, which writes first. */
static void child(int out, int with_child) {
  if (with_child) {
    if (fork() == 0) child(out, 0);
    wait(NULL);
  }
  if (write(out, with_child ? "b" : "a", 1) != 1) _exit(1);
  _exit(CHILD_EXIT);
}
int main(void) {
  int ends[2], status = 0;
  char text[MOST] = "";
  if (pipe(ends) != 0) return 1;
  pid_t pid = fork();
  if (pid < 0) return 1;
  if (pid == 0) child(ends[1], 1);
  close(ends[1]);
  size_t length = 0;
  ssize_t got;
  while ((got = read(ends[0], text + length, MOST - 1 - length)) > 0) length += got;
  if (waitpid(pid, &status, 0) != pid || !WIFEXITED(status)) return 1;
  printf("%s %d\n", text, WEXITSTATUS(status));
  return 0;
}
