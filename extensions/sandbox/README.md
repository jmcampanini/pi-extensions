# sandbox

Runs every command the model sends to `bash` inside an operating system sandbox, and reviews each request for more access before the command runs. Linux commands run under [Bubblewrap](https://github.com/containers/bubblewrap) and macOS commands under Seatbelt (`sandbox-exec`).

The extension replaces Pi's `bash` tool. Pi's `read`, `write`, and `edit` tools run inside Pi and are left alone, and so are commands you type yourself with `!`.


## How a command is handled

Each `bash` call becomes a review request that passes through a pipeline of stages, in the order settings list them. A stage does one of three things:

- approves the request and says with what access the command runs
- denies it with a reason, which goes back to the model
- passes it to the next stage, optionally leaving context that later stages can read

The first stage to approve or deny ends the review. When no stage decides, the request is denied.

With the default settings a command the model sends normally runs in the sandbox and nobody is asked. When the sandbox blocks it, the error goes back to the model, which can send the command again with an `escalation`. An escalation is reviewed by the remaining stages, ending with you. A [model stage](#model) placed before you decides most escalations without asking.


## The bash tool

The tool keeps Pi's `command` and `timeout` parameters and adds one.

| Parameter | Values | Meaning |
|---|---|---|
| `escalation.reason` | string | Why the command needs more than the default sandbox. Reviewers read it. |
| `escalation.access` | `"full"` or an object | `"full"` runs the command with no sandbox. An object keeps the sandbox and adds `network` (boolean), `write` (paths), and `read` (paths). |

```json
{
  "command": "npm install",
  "escalation": { "reason": "needs the npm registry and the npm cache", "access": { "network": true, "write": ["~/.npm"] } }
}
```

Paths may start with `~` and relative paths are resolved against the working directory. On Linux a `write` path the model asks for must already exist, and the call fails before review when it does not. A `write` path inside a folder the sandbox keeps read-only, such as `.pi` or the git `hooks` folder, fails before review too, because only `"full"` access can write there.

Pi's `shellPath` and `shellCommandPrefix` settings still apply. The prefix runs inside the sandbox with the command, and the rules read only the command the model sent.


## Settings

Under a `sandbox` key in `~/.pi/agent/settings.json` or `.pi/settings.json`. A field you leave out keeps the default shown here.

```json
{
  "sandbox": {
    "enabled": true,
    "network": false,
    "paths": {
      ".": "write",
      "/tmp": "write",
      "~/.ssh": "deny",
      "~/.aws": "deny",
      "~/.gnupg": "deny",
      "~/.pi/agent/auth.json": "deny",
      "~/.config/gh/hosts.yml": "deny"
    },
    "stages": [
      { "id": "sandbox-by-default", "type": "sandbox-by-default" },
      { "id": "human", "type": "human" }
    ]
  }
}
```

- `enabled` switches the whole extension on or off. See [Switching it off](#switching-it-off).
- `network` lets every sandboxed command reach the network.
- `paths` says what a sandboxed command may do with each path. See [Paths](#paths).
- `stages` is the pipeline. Stage ids must be unique, and the list cannot be empty. A `stages` list you set replaces the default list, so repeat the stages you want to keep.

Every stage entry also accepts `onError` (`"deny"` or `"pass"`, default `"deny"`), which says what a stage that fails counts as, and `contextOnly` (default `false`), which records the stage's approve or deny as context and lets the review continue.

While the sandbox is on, a setting that is present and wrong, including a misspelled key, stops every `bash` call with a message naming it, and the same message appears when a session starts. Nothing is dropped silently, because a dropped deny rule or a rule that falls back to `"full"` changes what runs without a sandbox. A settings file Pi could not load counts as wrong as well. Pi skips the whole file with one warning at startup when the file is not valid JSON or sits in a folder Pi cannot write its lock to, so the extension stops `bash` until the file is fixed and loaded again. The project's file is checked only when you trust the project, since Pi reads it only then. Pi reads settings when a session starts, so run `/reload` after a fix.


### Paths

Each entry in `paths` names a file or folder and gives it one of three values.

| Value | What a sandboxed command can do there |
|---|---|
| `"write"` | Read and change it. |
| `"read"` | Read it and change nothing. |
| `"deny"` | Nothing. The path is hidden. |

A path that no entry covers can be read and not changed. When entries are nested, the deepest one that holds a path decides. With the entries below a command can write anywhere in the project except `vendor`, and inside `vendor` it can still write to `patches`.

```json
{ "sandbox": { "paths": { "vendor": "read", "vendor/patches": "write" } } }
```

Your entries are added to the defaults, one path at a time, and nothing is replaced as a whole. The entries in a project's `.pi/settings.json` are added to the ones in `~/.pi/agent/settings.json` the same way. A project can therefore check in the folders it needs and leave everything else as it was.

```json
{ "sandbox": { "paths": { "../shared-fixtures": "write", "~/.kube": "deny" } } }
```

To change an entry that a default or another file set, name the same path with another value. `"~/.ssh": "read"` stops hiding that folder, and `"/tmp": "read"` stops commands from writing there. An entry cannot be removed, only changed.

- A path may start with `~`, and a relative path is resolved against the working directory.
- A path must not lead through a link that sits in or below a folder you own or can write, because a command could point that link somewhere else and the entry's access would follow. Such an entry is a wrong setting, so write the path without the link. A link in a system folder, such as `/tmp` on macOS, is fine.
- One path spelled two ways with different values, such as `~/.npm` and `/home/me/.npm`, is a wrong setting.
- An entry for a path that does not exist is not a wrong setting. Pi names such entries when a session starts, so a misspelled path shows up there.
- The entry for `auth.json` follows Pi's agent directory when `PI_CODING_AGENT_DIR` moves it.

No cache is writable by default. These are common entries to add for the tools a project uses.

```json
{
  "sandbox": {
    "paths": {
      "~/.npm": "write",
      "~/.cache/pip": "write",
      "~/.cache/uv": "write",
      "~/.cache/go-build": "write"
    }
  }
}
```


## For one session

The settings say what every session starts with. The `/sandbox` command and one choice in the approval prompt change that for the session you are in.

| Command | What it does |
|---|---|
| `/sandbox` | Says whether the sandbox is on, whether the settings switch the network on, and what this session added. |
| `/sandbox off`, `/sandbox on` | Switches the whole sandbox. See [Switching it off](#switching-it-off). |
| `/sandbox write <path>` | Lets sandboxed commands write to the path for the rest of the session. |
| `/sandbox read <path>` | Lets sandboxed commands read a hidden path for the rest of the session. |
| `/sandbox network on`, `/sandbox network off` | Switches the network for every sandboxed command in the session. |
| `/sandbox network` | Says whether sandboxed commands reach the network. |

- A path opened for the session behaves like an entry in `paths`. It opens the path that was named and nothing above it.
- The rest of the line is the path, so a path with spaces needs no quotes. One pair of quotes around it is taken off.
- `/sandbox write` cannot open a path the sandbox keeps read-only, such as `.pi`. On Linux the path must already exist. It warns when the path takes in your home folder.
- `/sandbox read` opens nothing for a path that does not exist.
- With the network on, every later command reaches it and nothing asks first. A sandboxed command can read most of the machine, so the hidden paths are then all that keeps a file from being sent somewhere. Only you can switch it, and the approval prompt never offers it. The footer shows `sandbox network on` whenever sandboxed commands reach the network, whether the command or the settings switched it on.
- When the model asks for paths with an escalation, the prompt offers to keep them. See [Stages](#stages).
- A path opened here cannot be closed again on its own. `/reload` returns the session to what the settings say.

None of this changes a settings file. Everything here returns to what the settings say when Pi loads its extensions again, which a restart, `/reload`, `/new`, and `/resume` all do. To keep a path for good, add it to `paths`. Each opened path is saved in the session file as a `sandbox-grant` entry, and each network switch as a `sandbox-network` entry.


## Switching it off

Two switches turn the sandbox off without removing the extension.

- `"enabled": false` in the settings keeps it off from the start of every session.
- `/sandbox off` turns it off for the session you are in, and `/sandbox on` turns it back on. `/sandbox` alone says which it is. The command changes no settings file, so the sandbox returns to what the settings say when Pi loads its extensions again, which a restart, `/reload`, `/new`, and `/resume` all do.

While it is off, `bash` is Pi's own tool again. Commands run with your full access, the tool takes no `escalation`, no stage reviews anything, and deny rules do not apply. The footer shows `sandbox off`, and Pi says so when a session starts with the sandbox off. Only you can switch it, since the model has no tool for it and cannot type a command. A command that is already running or waiting for your answer finishes the way it started, and every command that starts after a switch follows it. Each `/sandbox` switch is saved in the session file as a `sandbox-switch` entry.

A wrong setting elsewhere in the section only raises a warning while the sandbox is off, and stops `bash` again once it is on. Only `"enabled": false` counts as off, so a misspelled key or a value such as `"false"` leaves the sandbox on and is reported like any other wrong setting. A trusted project's `.pi/settings.json` can switch the sandbox off, as it can change every other setting here.


## Stages

| Type | What it does |
|---|---|
| `rules` | Decides from the command's words, using the rules you write. |
| `sandbox-by-default` | Approves a command that carries no escalation, to run in the default sandbox. Passes an escalation on. |
| `model` | Asks a model to approve or deny, from your prompts, the commands run so far, and the command asked. See [Model](#model). |
| `human` | Asks you to approve or deny, showing the access asked, with each path on its own line when there are several, the command, the model's reason, and what up to five earlier stages left as context. Paths are shown in full, and a long command or reason is cut so the question stays on screen, with a line that says how much was left out. Passes when Pi has no screen to ask on, as in print and JSON modes. |

When you approve, the command runs with exactly the access that was asked. When the request names paths, a third choice, "Approve, and keep the paths for this session", also opens those paths for every later command in the session. It keeps the paths that were asked and never the network. The model is told which paths stay open. What the sandbox already gives is left out of an escalation before anyone reviews it, so the prompt shows only what is new. An escalation with nothing new is no escalation, and the command is reviewed as if it had been sent without one. When you deny, a second prompt takes an optional note, and the note becomes the reason the model receives. Dismissing the question denies without a note.


### Rules

A rule matches any command that starts with its `words`. Each element is one word as the shell sees it, so `"-sS https://example.org"` written as one element matches nothing.

```json
{
  "id": "my-rules",
  "type": "rules",
  "rules": [
    {
      "words": ["gh", "pr", "view"],
      "outcome": "approve",
      "access": { "network": true, "read": ["~/.config/gh/hosts.yml"] }
    },
    { "words": ["git", "push"], "outcome": "approve" },
    { "words": ["git", "push", "--force"], "outcome": "deny", "reason": "Never force push. Use --force-with-lease." },
    { "words": ["head"], "outcome": "helper" }
  ]
}
```

| Outcome | Meaning |
|---|---|
| `approve` | The command may run with the rule's `access`, which is `"sandbox"`, `"full"`, or an object with `network`, `write`, and `read`. Without `access` the rule grants `"full"`. |
| `deny` | The line never runs. `reason` replaces the generated text the model receives. |
| `helper` | The command is harmless next to an approved one. A line made only of helpers is not approved. |

The stage reads the whole line with the [unbash](https://github.com/webpro-nl/unbash) parser and checks every command in it:

- A line is denied when any command in it matches a deny rule. This includes commands inside loops, subshells, and substitutions.
- A line is approved when it is plain, at least one command matches an approve rule, and every other command matches an approve or helper rule. It runs with everything the matching approve rules grant together.
- Otherwise the stage passes.

A plain line holds only commands made of literal words and quoted strings, joined by `&&`, `||`, `;`, `|`, or newlines. Redirects between file descriptors and to or from `/dev/null`, such as `2>&1`, keep a line plain. A variable, substitution, glob, brace expansion, leading `~`, heredoc, redirect to a file, `FOO=bar` prefix, subshell, loop, function, or background job makes a line not plain, and no approve rule matches it.

An approving rule takes the whole line out of the default sandbox, helpers included, so grant the narrowest `access` that works.


### Model

A model stage sends the request to a model, and the model approves or denies it. Put the stage after `sandbox-by-default` and before `human`. It then reviews escalations only, and you are asked about nothing it decides.

```json
{
  "sandbox": {
    "stages": [
      { "id": "sandbox-by-default", "type": "sandbox-by-default" },
      {
        "id": "reviewer",
        "type": "model",
        "model": "openai/codex-auto-review",
        "content": ["Repositories under github.com/me are mine and trusted."]
      },
      { "id": "human", "type": "human" }
    ]
  }
}
```

| Setting | Default | Meaning |
|---|---|---|
| `model` | none, required | The model that reviews, written `provider/id`. Pi must know the model and hold credentials for its provider. |
| `files` | `["AGENTS.md"]` | Instruction files the reviewer trusts as your own word. Paths may start with `~`, and relative paths are resolved against the working directory, so the default is the one `AGENTS.md` there. Pi itself also loads the `AGENTS.md` of folders above and your global one, and the reviewer reads those only when you list them. A file that does not exist is left out, and so is a file of a project you have not trusted. A file that is there and cannot be read fails every review of the stage. |
| `content` | `[]` | Rules of your own, each one sentence or so, added to the reviewer's policy. |

The stage is written for `codex-auto-review`, the model OpenAI's Codex uses for the same job, and its policy is adapted from Codex's. Pi's model list leaves that model out, so add it to `~/.pi/agent/models.json` under the provider that serves it for you, then run `/reload`:

```json
{
  "providers": {
    "openai": {
      "models": [
        { "id": "codex-auto-review", "name": "Codex Auto Review", "reasoning": true, "contextWindow": 272000, "maxTokens": 10000 }
      ]
    }
  }
}
```

Each review is one request, built from the session as it stands. The reviewer reads, in this order:

- its policy, with your `content` rules and your `files`
- the prompts you typed or sent over RPC, which are the only part of the session that can authorize a command
- every tool call and tool result, each cut to about 4,000 bytes, with the start and the end kept
- what earlier stages left as context
- the command, the access asked, and the model's reason, which counts as a claim

It never reads what the agent wrote or thought. A message in your name that you did not type, such as one another extension sent, is shown to it as unverified. Each entry is written on one line with its line breaks escaped, and the reviewer is told which entries are your prompts, so that text inside a tool result does not pass for one.

Of a long session it reads the newest part: up to about 80,000 bytes of your prompts, each cut to about 20,000, and up to about 40,000 bytes of tool entries. When one of the two fills up, the oldest half of it is left out at once, and the reviewer is told that entries are missing.

The reviewer answers with a risk level (`low`, `medium`, `high`, or `critical`), how far your prompts authorize the command (`unknown`, `low`, `medium`, or `high`), an outcome, and one sentence of rationale. The policy allows low and medium risk, allows high risk only when you authorized the command at least in substance, and never allows critical risk. A rule of yours in `content` or in an instruction file that forbids a command denies it at any risk level. The stage holds an allow to those two limits itself, so an allow that breaks one becomes a denial.

- An allow approves the command with exactly the access that was asked.
- A denial is final. The rationale goes to the model as the reason, and Pi shows you the verdict. With `"contextOnly": true` the stage only advises: the next stage decides, and your prompt shows what the reviewer would have done.
- A review that does not produce a whole verdict within three tries and 90 seconds fails the stage, and so does a model Pi cannot reach. With `"onError": "pass"` the request then goes on to the next stage. If it reaches a human stage and Pi has a screen, the prompt shows the failure. When the request ends up denied because of the failure, the model is told that the review failed and that this is no judgment of the command.

To run a command the reviewer denied, tell the model in a prompt that you approve it. The retry is reviewed again, with your prompt as authorization. Two kinds of denial stay however you approve: a `critical` verdict, and a command that a rule of yours forbids outright, in `content` or in an instruction file. `/sandbox off`, an approve rule, or a change to your rule is the way past those.

When a session starts, Pi names anything that keeps a model stage from working as set up: a model it cannot reach, an instruction file it cannot use, the files left out because the project is not trusted, and the files you listed that nothing has the name of. Where Pi has no screen, as in print mode, these notices and the notice of a denial go to the error stream.

The verdict is saved with the decision. Each prompt you type is also marked in the session file with a `sandbox-user-prompt` entry that holds a hash of its text, which is how the reviewer tells your prompts from other messages.


## The sandbox

A sandboxed command can read the whole machine except the paths set to `"deny"`, and can write only to the paths set to `"write"`. These additions are built in:

- The repository's git folder is writable, including the shared one of a linked worktree that sits outside the project, so commits work. An entry in `paths` for that folder changes this. A worktree's `.git` file is believed only when the folder it points at names the worktree back, so a command cannot repoint it to open another folder.
- The project's `.pi` folder and the git folder's `hooks`, `config`, and `config.worktree` stay read-only, because each can make a later command run outside the sandbox. The records git keeps of other worktrees stay read-only too, so a command changes only the worktree it runs in. Only `"full"` access can write to them.
- On Linux a sandboxed command cannot open a Unix socket or make a datagram socket pair, with or without network access. Services that listen on a socket file, such as systemd, D-Bus, Docker, and tmux, would otherwise run commands outside the sandbox on its behalf.
- On Linux a sandboxed command runs in a process namespace of its own, so it cannot signal a process outside the sandbox. Where the kernel refuses that namespace a `/proc` of its own, as in a Sysbox 0.6 system container, the sandbox keeps the host's `/proc` instead, read-only with every mount under it, and says so the first time a command runs and in `/sandbox`.
- On macOS the per-user temp folder that `$TMPDIR` names is writable as well as `/tmp`.
- On macOS a sandboxed command can look up only a few Mach services, the system services a program reaches by name: user and group names, file watching, and the process list, plus certificate checks and DNS and proxy settings once it has network access. Every other lookup is denied, which closes LaunchServices, Apple Events, the pasteboard, and the keychain, so `open` and `osascript` cannot start a program outside the sandbox, and no command reads the clipboard or a keychain secret.

Access granted by an approval adds to this for one command and takes nothing away. A granted path opens a hidden path only by naming it or a path inside it. A grant for a folder leaves what is hidden inside that folder hidden.


## What the model sees

- A denial reads `Denied by <stage id>. <reason>`, followed by a line that tells the model to attempt no workaround, and to stop and ask you unless it has a materially safer alternative. After a `critical` verdict the line tells it that your approval does not help, so it stops and tells you unless it has a materially safer alternative. When no stage decided, the stage id is `pipeline`, and the reason names any stage that failed on the way. A denial that comes from a stage failing is followed instead by a line that says the review failed before any stage made a final decision.
- When a sandboxed command fails and its output looks like a block, one line is appended, such as `This looks like a sandbox block on /home/me/.npm/_cacache. Re-send with an escalation if the command needs more access.`
- When you keep an escalation's paths for the session, a note after the command's output lists them and says later commands need no escalation for them.
- Context stays between the stages. The model never sees it.

Each decision is also saved in the session file as a `sandbox-decision` entry, with the stage that decided, its reason, the access granted, and the context.


## Limits

- Deny rules are best effort. A command hidden behind `bash -c`, `env`, `xargs`, or a script file is not matched. The sandbox is what holds then.
- The block hint is a guess from the program's own error text. Neither sandbox reports a denial to the extension, so the hint can miss a block and can blame the sandbox for an ordinary permission error. It is added only when the command exits with an error, so a blocked command whose output is piped into `head` or `tail` gets none.
- When the sandbox cannot start, every `bash` call fails with the cause. Bubblewrap needs unprivileged user namespaces, which some distributions turn off. `/sandbox off` or `"enabled": false` lets commands run without it.
- On Linux a hidden folder appears as an empty folder that cannot be listed, and a hidden file cannot be opened. An entry for a path that does not exist is skipped, so inside a writable folder a command can still create that path.
- The place each path in the settings leads to is worked out once, when Pi loads the extension, and a path opened for the session keeps the place it had then. When a link at such a path or above it is new or points elsewhere, every sandboxed command is refused until you undo the change or name the new place in the settings.
- A built-in entry is held to the same rule about links. When your `~/.ssh` is a link to another folder, `bash` stops with a message that names that folder, until you add an entry for it to `paths`. That entry is what keeps the folder hidden if the link is ever pointed elsewhere.
- On Linux a `"read"` or `"write"` entry for `/dev` or `/proc`, or for a folder above them, leaves the sandbox its own `/dev` and `/proc`. A `"deny"` entry hides them.
- Where the sandbox keeps the host's `/proc`, nothing opens `/`, `/proc`, or a path inside `/proc` for writing, since that would make `/proc` writable. A `"write"` entry in `paths` for `/proc` or a path inside it stops every command with a message that names the entry, an escalation that asks for one fails before review, and `/sandbox write` opens nothing. The process ids in that `/proc` are the host's, while a command's own are the sandbox's. `ps` and `pgrep` list a command's processes under host ids that `kill` and `pkill` cannot use, and `/proc/$$` names some other process or none. `kill $!` still reaches a child the command started. A sandboxed command can list every process the host's `/proc` shows and read what it shows any user about them, such as their command lines. Whether it can read their environment or reach their files through `/proc` is left to the kernel's checks on the process that asks, which refused both in the Sysbox containers this was tried in.
- Hiding a file does not hide a key held in an environment variable. Every command inherits Pi's environment.
- A helper in an approved line gets that line's access.
- Pi does not tell an extension which settings files it loaded, so the extension looks at the files itself, a moment after Pi did. A file that changed in that moment, or one Pi skipped because another program held its lock, goes unnoticed, and Pi's startup warning is then the only sign.
- On Linux a process a sandboxed command leaves running in the background is stopped when the command returns. A dev server or watcher that must keep running needs `"full"` access. On macOS such a process keeps running inside the sandbox, and one that started its own session also outlives a timeout.
- On macOS a sandboxed command cannot move or delete a folder that holds a hidden or read-only path, which includes the project folder and the git folder.
- On macOS programs that run as another user, such as `ps`, `top`, and `sudo`, do not start.
- On macOS `open`, `pbcopy`, and `pbpaste` fail at once, and so does an `osascript` script that controls another app, sometimes as a syntax error, because they need system services the sandbox closes. A program that needs another closed service fails in its own way, often with an error that does not mention the sandbox. All of these work with `"full"` access.
- On macOS a tool that keeps its login in the keychain, such as `gh` or git's `osxkeychain` credential helper, runs signed out, and may report its token as invalid or ask for a username. What it can do signed out still works with `network` access, and what needs the login needs `"full"` access.
- On macOS two kinds of failure go away with `network` access, and neither mentions the sandbox. An `osascript` scripting addition such as `do shell script` fails as a syntax error. `codesign -v` and `security verify-cert` can fail as untrusted, as a modified signature, or as `No error.` with a failing exit code, even for a local file, because the system's certificate service is open only with `network` access. `openssl verify -CAfile ca.pem leaf.pem` works without it. `display notification` is an exception: with `network` access it exits 0 and shows nothing, and it needs `"full"` access.
- Git protection covers the default `hooks` folder and the config files. Hooks kept elsewhere through `core.hooksPath` are ordinary project files, which a sandboxed command can edit like any other. A submodule's git folder is not writable, so commits inside a submodule need an escalation.
- On Linux `bwrap` is taken from the first `PATH` folder that a sandboxed command cannot write to, and it is started directly, with no shell in between. Programs built for a second architecture, such as 32-bit programs on a 64-bit machine, are killed inside the sandbox, and programs that need a Unix socket of their own need `"full"` access.
- From a repository's main checkout, `git worktree add` and `git worktree remove` need `"full"` access, because they write the records of other worktrees. In a linked worktree `git gc` finishes its work and prints an error about another worktree's `HEAD`, for the same reason.
- macOS confinement is weaker than Linux. The Seatbelt profile allows whatever it has no rule for, and its rules cover files, the network, Mach service lookups, and Apple Events. With `network` granted, a macOS command can also connect to Unix sockets.

- A model stage judges from what it is shown. It cannot open a script before the command runs it, look up where a variable is set, or check that a remote is yours, so say what is routine for you in `content`. It is a model, so text in a tool result can mislead it and it can be wrong. The sandbox still holds for everything an approved command was not granted.
- A model stage sends your prompts, the session's tool calls and results, and its instruction files to the model's provider on every review, and each review is a model call that the command waits for.
- A model stage reads its instruction files once, when the session starts, so an edit counts from the next session or `/reload`. A file over 32,000 bytes fails every review of the stage until it is shortened or taken out of `files`.
- A model stage reads a project's instruction files only when you decided to trust the project: Pi holds your saved yes for it, which `/trust` gives, or you started Pi in it with `--approve`. Pi itself also counts a folder as trusted when nothing in it needs the decision, such as a fresh clone with only an `AGENTS.md`, and the stage leaves that folder's files out and says so when the session starts. After `/trust`, the files are read from the next `/reload` or session on.
- A prompt counts as yours when you typed it or sent it over RPC and its text reached the session unchanged. Anything an extension loaded before this one added to the prompt counts as yours too, and so do the contents of a file attached with `@file` on Pi's command line. A prompt from before the model stage was set up, one that Pi expanded from a skill or a prompt template, and one an extension loaded after this one rewrote are shown to the reviewer as unverified.
- The task a [subagent](../subagent/README.md) child receives arrives as a typed prompt, so in the child it counts as yours, although the parent model wrote it.

Planned work is in [ROADMAP.md](ROADMAP.md).


## Development

`index.ts` registers the tool, and `settings.ts` reads the settings. The `review` folder decides whether a command may run: `review.ts` is the pipeline, `stages.ts` builds the stages, and each stage type has a file of its own: `sandbox-by-default.ts`, `human.ts`, `rules.ts` with `shell.ts` for rule matching, and `model.ts`. The model stage is `model.ts`, which asks and reads the verdict, `prompt.ts` and `evidence.ts`, which lay out what the reviewer reads, and `policy.ts`, the reviewer's instructions, adapted from the Codex CLI under the Apache License 2.0 in `CODEX-LICENSE`. `host.ts` gives that stage what it needs from Pi: the session, the instruction files, and the model call. The `engine` folder confines the command that runs: `policy.ts` turns the settings, what the session added, and an access value into one rule for each path, `engine.ts` picks the sandbox for this machine, and `run.ts` starts it. `engine/linux` holds Bubblewrap's arguments and the socket filter, and `engine/macos` holds the Seatbelt profile. The tests in `index.test.ts` that run commands need a working sandbox and are skipped where there is none. CI sets `SANDBOX_TESTS=required` on its Linux and macOS runners, which makes a missing sandbox fail the run.
