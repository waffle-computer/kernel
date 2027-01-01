package main

import "syscall"

func exec(path string, args, env []string) error { return syscall.Exec(path, args, env) }
