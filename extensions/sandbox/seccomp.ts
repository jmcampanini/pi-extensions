const AF_UNIX = 1;
const EPERM = 1;
const ENOSYS = 38;
const X32_SYSCALL_BIT = 0x40000000;

/** Audit architecture value and syscall numbers the filter needs, per `process.arch`. */
const ARCHITECTURES: Partial<Record<NodeJS.Architecture, { audit: number; socket: number; ioUringSetup: number }>> = {
	x64: { audit: 0xc000003e, socket: 41, ioUringSetup: 425 },
	arm64: { audit: 0xc00000b7, socket: 198, ioUringSetup: 425 },
};

const LOAD_WORD = 0x20;
const JUMP_IF_EQUAL = 0x15;
const JUMP_IF_AT_LEAST = 0x35;
const RETURN = 0x06;
const ALLOW = 0x7fff0000;
const KILL_PROCESS = 0x80000000;
const FAIL_WITH = 0x00050000;
const SYSCALL_NUMBER = 0;
const ARCHITECTURE = 4;
const FIRST_ARGUMENT = 16;

/**
 * A seccomp program for Bubblewrap's `--seccomp` that stops a command from opening Unix sockets, or undefined
 * when this architecture has none. A read-only mount does not stop a connection to a socket file, and services
 * that listen on one, such as the user's systemd and D-Bus, would run commands outside the sandbox.
 * io_uring is refused too, because it can open a socket without the `socket` call.
 */
export function unixSocketFilter(arch: NodeJS.Architecture): Buffer | undefined {
	const target = ARCHITECTURES[arch];
	if (target === undefined) return undefined;

	const program: [code: number, ifTrue: number, ifFalse: number, value: number][] = [
		[LOAD_WORD, 0, 0, ARCHITECTURE],
		[JUMP_IF_EQUAL, 1, 0, target.audit],
		[RETURN, 0, 0, KILL_PROCESS],
		[LOAD_WORD, 0, 0, SYSCALL_NUMBER],
		[JUMP_IF_AT_LEAST, 0, 1, X32_SYSCALL_BIT],
		[RETURN, 0, 0, KILL_PROCESS],
		[JUMP_IF_EQUAL, 0, 1, target.ioUringSetup],
		[RETURN, 0, 0, FAIL_WITH | ENOSYS],
		[JUMP_IF_EQUAL, 0, 3, target.socket],
		[LOAD_WORD, 0, 0, FIRST_ARGUMENT],
		[JUMP_IF_EQUAL, 0, 1, AF_UNIX],
		[RETURN, 0, 0, FAIL_WITH | EPERM],
		[RETURN, 0, 0, ALLOW],
	];

	const bytes = Buffer.alloc(program.length * 8);
	program.forEach(([code, ifTrue, ifFalse, value], index) => {
		bytes.writeUInt16LE(code, index * 8);
		bytes.writeUInt8(ifTrue, index * 8 + 2);
		bytes.writeUInt8(ifFalse, index * 8 + 3);
		bytes.writeUInt32LE(value, index * 8 + 4);
	});
	return bytes;
}
