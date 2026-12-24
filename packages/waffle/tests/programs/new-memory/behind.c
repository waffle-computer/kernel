/* In a memory of its own. */
#include "behind.h"

static pid_t begin_child(void) { return fork(); }
int main(int count, char **words) { return behind(count, words); }
