# sandbox roadmap

- [ ] **An automatic reviewer that uses the Codex models.** A new stage type that reads the command, the escalation, and the context, and approves, denies, or leaves a risk opinion for the human stage. The stage contract already carries everything it needs, and `contextOnly` lets it advise without deciding.
- [ ] **Seatbelt's denial output on macOS.** Seatbelt writes every denial to the system log with the action and the path. Reading the entries for a command would let the block hint name exactly what was blocked.
- [ ] **A way to learn what was blocked on Linux.** Bubblewrap reports nothing, so the hint reads the program's own error text. Revisit this with a look at system call tracing and seccomp notifications.
- [ ] **A deny-by-default Mach policy on macOS.** The Seatbelt profile allows Mach services unless it names them, which leaves routes to `launchd` open. Closing the whole class means allowing only the services ordinary tools need, checked against git, node, npm, python, and curl on a Mac.
- [ ] **CI checks on macOS.** The check runs on a Linux runner, where the Bubblewrap tests start a real sandbox. A job on a macOS runner would run the Seatbelt tests on every pull request as well.
- [ ] **Support for more directories.** Let the user name further folders a command may work in beyond the project, its git folder, and `/tmp`, such as a second checkout or a tool's cache.
- [ ] **Support for the other tools.** Pi's `read`, `write`, and `edit` tools run outside the sandbox today. Apply the same access rules to them.
