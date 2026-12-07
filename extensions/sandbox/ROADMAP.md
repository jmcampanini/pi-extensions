# sandbox roadmap

- [x] **An automatic reviewer that uses the Codex models.** The `model` stage reads the command, the escalation, your prompts, and the session's tool calls, and approves or denies. `contextOnly` lets it advise without deciding.
- [ ] **A stage that attaches the files a command names.** The reviewer cannot open a script before the command runs it or see how much a delete would remove. A stage ahead of it could read the files and folders the command line names and leave their contents as context, with no extra model call.
- [ ] **A stop after repeated denials.** Codex interrupts the turn after three denials in a row or ten of the last fifty reviews, so an agent cannot keep probing the reviewer.
- [ ] **A command to approve a denied escalation.** Approving one of the reviewer's recent denials from a list, as Codex's `/approve` does, would replace telling the model in a prompt.
- [ ] **A second look when the user types during a review.** A verdict reached before a new prompt arrived can rest on authorization the prompt took back. Codex discards such a verdict and reviews again.
- [ ] **Trusted remotes for the reviewer.** Telling the reviewer which git remotes the repository had when the session started would let a requested push through without a rule in `content`.
- [ ] **Seatbelt's denial output on macOS.** Seatbelt writes every denial to the system log with the action and the path. Reading the entries for a command would let the block hint name exactly what was blocked.
- [ ] **A way to learn what was blocked on Linux.** Bubblewrap reports nothing, so the hint reads the program's own error text. Revisit this with a look at system call tracing and seccomp notifications.
- [ ] **Support for the other tools.** Pi's `read`, `write`, and `edit` tools run outside the sandbox today. Apply the same access rules to them.
- [ ] **Support for T3 Code.** T3 Code starts Pi in RPC mode and asks about tool calls itself, according to the thread's runtime mode. Make the two work together, so that the sandbox's question appears in T3 Code, a command is asked about once, and the runtime mode is taken into account. Nothing here has been run under T3 Code yet.
