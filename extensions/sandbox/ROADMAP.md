# sandbox roadmap

- [ ] **An automatic reviewer that uses the Codex models.** A new stage type that reads the command, the escalation, and the context, and approves, denies, or leaves a risk opinion for the human stage. The stage contract already carries everything it needs, and `contextOnly` lets it advise without deciding.
- [ ] **Seatbelt's denial output on macOS.** Seatbelt writes every denial to the system log with the action and the path. Reading the entries for a command would let the block hint name exactly what was blocked.
- [ ] **A way to learn what was blocked on Linux.** Bubblewrap reports nothing, so the hint reads the program's own error text. Revisit this with a look at system call tracing and seccomp notifications.
- [ ] **A deny-by-default Mach policy on macOS.** The Seatbelt profile allows Mach services unless it names them, which leaves routes to `launchd` open. Closing the whole class means allowing only the services ordinary tools need, checked against git, node, npm, python, and curl on a Mac.
- [ ] **CI checks on macOS.** The check runs on a Linux runner, where the Bubblewrap tests start a real sandbox. A job on a macOS runner would run the Seatbelt tests on every pull request as well.
- [ ] **Support for more directories.** The defaults are small on purpose: three hidden credential folders and two writable places. Decide which further folders should be hidden or writable out of the box, such as other credential stores and the caches of common tools.
- [ ] **Support for the other tools.** Pi's `read`, `write`, and `edit` tools run outside the sandbox today. Apply the same access rules to them.
- [ ] **Support for T3 Code.** T3 Code starts Pi in RPC mode and asks about tool calls itself, according to the thread's runtime mode. Make the two work together, so that the sandbox's question appears in T3 Code, a command is asked about once, and the runtime mode is taken into account. Nothing here has been run under T3 Code yet.
