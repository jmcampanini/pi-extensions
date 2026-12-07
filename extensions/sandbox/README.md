# sandbox

Runs every command the model sends to `bash` inside an operating system sandbox, and reviews each request for more access before the command runs. Linux commands run under [Bubblewrap](https://github.com/containers/bubblewrap) and macOS commands under Seatbelt (`sandbox-exec`).

The extension replaces Pi's `bash` tool. Pi's `read`, `write`, and `edit` tools run inside Pi and are left alone, and so are commands you type yourself with `!`.


## How a command is handled

Each `bash` call becomes a review request that passes through a pipeline of stages, in the order settings list them. A stage does one of three things:

- approves the request and says with what access the command runs
- denies it with a reason, which goes back to the model
- passes it to the next stage, optionally leaving context that later stages can read

The first stage to approve or deny ends the review. When no stage decides, the request is denied.

With the default settings a command the model sends normally runs in the sandbox and nobody is asked. When the sandbox blocks it, the error goes back to the model, which can send the command again with an `escalation`. An escalation is reviewed by the remaining stages, ending with you.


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

Every stage entry also accepts `onError` (`"deny"` or `"pass"`, default `"deny"`), which says what a stage that throws counts as, and `contextOnly` (default `false`), which records the stage's approve or deny as context and lets the review continue.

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


## The sandbox

A sandboxed command can read the whole machine except the paths set to `"deny"`, and can write only to the paths set to `"write"`. These additions are built in:

- The repository's git folder is writable, including the shared one of a linked worktree that sits outside the project, so commits work. An entry in `paths` for that folder changes this. A worktree's `.git` file is believed only when the folder it points at names the worktree back, so a command cannot repoint it to open another folder.
- The project's `.pi` folder and the git folder's `hooks`, `config`, and `config.worktree` stay read-only, because each can make a later command run outside the sandbox. The records git keeps of other worktrees stay read-only too, so a command changes only the worktree it runs in. Only `"full"` access can write to them.
- On Linux a sandboxed command cannot open a Unix socket or make a datagram socket pair, with or without network access. Services that listen on a socket file, such as systemd, D-Bus, Docker, and tmux, would otherwise run commands outside the sandbox on its behalf.
- On macOS the per-user temp folder that `$TMPDIR` names is writable as well as `/tmp`.
- On macOS a sandboxed command can look up only a few Mach services, the system services a program reaches by name: user and group names, file watching, and the process list, plus certificate checks and DNS and proxy settings once it has network access. Every other lookup is denied, which closes LaunchServices, Apple Events, the pasteboard, and the keychain, so `open` and `osascript` cannot start a program outside the sandbox, and no command reads the clipboard or a keychain secret.

Access granted by an approval adds to this for one command and takes nothing away. A granted path opens a hidden path only by naming it or a path inside it. A grant for a folder leaves what is hidden inside that folder hidden.


## What the model sees

- A denial reads `Denied by <stage id>. <reason>`. When no stage decided, the stage id is `pipeline`.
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

Planned work is in [ROADMAP.md](ROADMAP.md).


## Development

`index.ts` registers the tool, and `settings.ts` reads the settings. The `review` folder decides whether a command may run: `review.ts` is the pipeline, `stages.ts` builds the stages, and `rules.ts` with `shell.ts` holds rule matching. The `engine` folder confines the command that runs: `policy.ts` turns the settings, what the session added, and an access value into one rule for each path, `engine.ts` picks the sandbox for this machine, and `run.ts` starts it. `engine/linux` holds Bubblewrap's arguments and the socket filter, and `engine/macos` holds the Seatbelt profile. The tests in `index.test.ts` that run commands need a working sandbox and are skipped where there is none. CI sets `SANDBOX_TESTS=required` on its Linux and macOS runners, which makes a missing sandbox fail the run.
