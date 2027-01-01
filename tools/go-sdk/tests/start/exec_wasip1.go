package main

import (
	"runtime"
	"syscall"
	"unsafe"
)

// The start record of docs/host-abi.md.
type startRecord struct{ path, argv, envp uint32 }

//go:wasmimport runtime_proc exec
func kernelExec(record unsafe.Pointer, size int32) int32

func exec(path string, args, env []string) error {
	var texts [][]byte
	text := func(s string) uint32 {
		bytes := append([]byte(s), 0)
		texts = append(texts, bytes)
		return uint32(uintptr(unsafe.Pointer(&bytes[0])))
	}
	list := func(all []string) []uint32 {
		pointers := make([]uint32, 0, len(all)+1)
		for _, s := range all {
			pointers = append(pointers, text(s))
		}
		return append(pointers, 0)
	}
	argv, envp := list(args), list(env)
	record := &startRecord{
		path: text(path),
		argv: uint32(uintptr(unsafe.Pointer(&argv[0]))),
		envp: uint32(uintptr(unsafe.Pointer(&envp[0]))),
	}
	result := kernelExec(unsafe.Pointer(record), int32(unsafe.Sizeof(*record)))
	runtime.KeepAlive(texts)
	runtime.KeepAlive(argv)
	runtime.KeepAlive(envp)
	return syscall.Errno(-result)
}
