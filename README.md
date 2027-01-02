# baton

A notebook of projects, tasks and notes that you and Claude share.

You use it in a browser, on a computer or a phone. Claude uses it over MCP, from
the Claude apps and from Claude Code on any of your machines. Both see the same
thing: what there is to do, what is being worked on, what is stuck, and what was
found out along the way.

It can also [run a task while you are away](#running-a-task-while-you-are-away):
you release it with your passkey, and one of your machines does it.

## Using it

**In a Claude chat**, once it is connected: "create a vacation project and add a
task to research beach towns", "what is waiting on me?", "plan this feature and
put the tasks in baton".

**In Claude Code**, in a folder you have linked: "find an open task from this
project that isn't blocked and knock it out". Claude claims the task, tells you
which one it took, does it under that session's normal permissions, and leaves a
report on it.

**On the website**: read, search, edit, answer questions, approve finished work.

### Tasks

A task is **open**, **in progress**, **needs you**, **in review** or **done**.
It can have a priority, a due date, subtasks, a machine it must run on, and
other tasks it waits for.

*Blocked* is not something you set. A task is blocked while anything it waits
for, or anything its parent waits for, is unfinished.

The **next task** is the most urgent one that is open, not blocked, has no open
subtasks, and is not reserved for a different machine. Ties go to the nearest
due date, then the oldest.

Starting a task **claims** it, so two sessions never do the same one. A claim
lapses after two hours without a word from the session, and the task goes back
on the list with its notes intact.

Deleted tasks and notes stay in the trash for 30 days. History keeps the earlier
text of anything that gets rewritten, whoever rewrote it.

## Running a task while you are away

Open a task on your phone, press **Run unattended**, and confirm with your
passkey. The machine you chose picks it up within half a minute. Claude works
alone, on a new branch in a folder of its own, so your copy is left as it is. It
never merges.

You get one notification when it finishes, fails or needs you. If it needs you,
the run's page shows the exact commands it wants. Tick the ones you allow, add a
message if you like, and confirm once. The same session carries on, and each
command you allowed can run once.

It always stops before `git push`, `gh` and `npm publish`. Add your own, such as
`./deploy.sh`, under **Ask me first** when you edit a project.

For now a run is one task, in a Git project, for up to two hours, and a machine
does one at a time.

### Setting up a machine for it

Do [Setting up a machine](#setting-up-a-machine) first, then:

1. Update Claude Code with `claude update`. Runs need 2.1.259 or later. Sign it
   in with `claude auth login`.
2. Open Settings on the website once, and add an [ntfy](https://ntfy.sh) address
   for notifications.
3. If you linked the project before this existed, run `baton link` in it again,
   so the machine remembers the folder.
4. Leave this running in a terminal:

```bash
baton work
```

The first time, it lists your passkeys and asks whether to trust them. Run
`baton trust` when you add or remove one. The computer has to stay awake.

Runs cannot use your SSH keys. For them to push, the project's remote has to be
an `https://` one that Git can sign in to without asking.

### What protects you, and what does not

- Your passkey signs everything Claude is given: the task, its notes, the
  commands to ask about, the machine and the model. The worker checks that
  signature itself, so neither Claude, a stolen machine token, nor someone
  editing the database can start work or allow a command.
- It does not protect you from Baton's own website being taken over, since that
  page decides what you are shown before you sign.
- Commands to ask about are matched by how they are written. Claude is told not
  to work around them, and its own safety check is on as well, but a script that
  pushes from the inside would not be caught. **Keep production logins off any
  machine that runs this.**

## Running it

[DEPLOY.md](DEPLOY.md) puts it on Firebase, where your phone can reach it.

To try it on your own computer you need Node 24, Java 21 or later, and the
Firebase CLI (`npm install -g firebase-tools`). There is no build step.

```bash
npm install
npm run dev
```

That runs on `http://localhost:8787` with Google's Firestore emulator, and keeps
what you write in `data/emulator` when you stop it with Ctrl+C. Signing in needs
the sign-in app, [Doorman](https://github.com/Oddjob-Studio/doorman), running too;
its README says how.

| Variable | Default | Purpose |
| - | - | - |
| `BATON_PUBLIC_URL` | `http://localhost:8787` | The address people type. The sign-in app lists the same one |
| `BATON_AUTH_URL` | `http://localhost:8788` | The sign-in app |
| `BATON_HOST` / `PORT` | `127.0.0.1` / `8787` | Listen address |
| `GOOGLE_CLOUD_PROJECT` | found automatically on Google | Whose Firestore to use |
| `TZ` | the system's | Decides when a due date is overdue |

## Connecting Claude

**The Claude apps.** Add a custom connector with the address
`https://your-baton/mcp`. Claude opens the sign-in app in a browser, you sign in
with your passkey and allow it.

**Claude Code on a machine.** See below.

## Setting up a machine

Works on macOS, Windows and Linux. The machine needs
[Node](https://nodejs.org) 20 or later, which brings `npm` with it, and
[Claude Code](https://code.claude.com/docs/en/setup). You do not need a copy of
this repository.

**1. Install the command.** Your own Baton serves it:

```bash
npm install -g https://your-baton/baton.tgz
```

**2. Connect the machine.** On the website, go to Settings, give the machine a
name and press **Add machine**. It shows this command with the address and code
filled in. Run it within 15 minutes; the code works once.

```bash
baton setup https://your-baton CODE
```

**3. Link each project.** Create the project on the website or from a Claude
chat, then run this inside its folder and pick it from the list:

```bash
baton link
```

**4. Check it.** This shows what the machine is connected to and linked with:

```bash
baton status
```

Then start a new Claude Code session in the folder and ask what is open in Baton.

Linking adds Baton to Claude Code for that folder only, in your own config and
not in the repository. If you keep several accounts apart with
`CLAUDE_CONFIG_DIR`, pass `--config-dir` once for each. The folder's path is
never sent to Baton.

| | |
| - | - |
| Update the command | Repeat step 1 |
| Unlink a folder | `baton unlink` inside it |
| Cut a machine off | Settings on the website → Remove |
| Run released tasks | `baton work` |
| Change which passkeys it trusts | `baton trust` |
| Uninstall the command | `npm uninstall -g @oddjob-studio/baton` |

| Problem | What to do |
| - | - |
| `baton` is not found after installing | Open a new terminal. With nvm, each Node version has its own commands, so repeat step 1 after switching |
| `EACCES` while installing | Your Node needs administrator rights to install commands. Install Node with [nvm](https://github.com/nvm-sh/nvm) instead of using `sudo` |
| PowerShell says running scripts is disabled | Use Command Prompt |
| `npm update -g` stops with a 404 | This command is not in npm's registry. Update the others by name, such as `npm update -g typescript` |
| "Could not run claude" | Check that `claude --version` works. On Windows, install Claude Code with its own installer, not npm |
| The code is wrong, used or expired | Press Add machine again with the same name |
| The machine is not recognised | It was removed in Settings. Repeat step 2, then step 3 in each folder |

## Who can do what

| | Gets in with | Can |
| - | - | - |
| You | A passkey, in the sign-in app | Everything, on the website |
| A Claude app | OAuth, which you allow in the sign-in app | Read and change projects, tasks and notes |
| Claude Code on a machine | That machine's token | The same |

- Signing in lives in a separate app, Doorman, that your other tools can share. Baton keeps
  only the public half of your passkeys, for workers to check signatures with, and asks that app about each visitor at most once a minute. If it
  is down you cannot get in, but your machines still can.
- Nothing Claude or a machine holds opens the website, and releasing work takes
  your passkey as well.
- Machine tokens are stored as hashes. Removing a machine in Settings cuts it off
  at once. Disconnecting a Claude app, in the sign-in app, takes up to a minute.
- A machine's own token is readable by anything running as you on that machine,
  in `~/.baton/machine.json` and in Claude Code's config.
- Text written by agents is shown without raw HTML, scripts or remote images.

## The code

| | |
| - | - |
| `src/core/notebook.ts` | Every rule about projects, tasks, notes and claims, in memory |
| `src/core/store.ts` | Keeps the notebook in step with Firestore |
| `src/web/` | The website |
| `src/mcp/server.ts` | Claude's tools |
| `src/signin.ts` | Asks the sign-in app who someone is. A copy of its `kit/signin.ts`; change it there |
| `src/machine/cli.js` | The `baton` command |
| `src/machine/worker.js` | `baton work`: runs Claude on released tasks |
| `src/machine/signed.js` | Checks a passkey's signature, on the server and on each machine |
| `src/machine/package.ts` | Packs the command for `npm install`, served at `/baton.tgz` |

```bash
npm test
```

## What comes next

Agreed, and not built:

1. **Try it on Windows.** The worker has only been run on a Mac.
2. **Several tasks in one run**, finishing what it can before stopping.
3. **Choosing the Claude account** for a run.
4. **Projects that are not in Git**, run from a copy.
5. **Starting the worker with the computer**, rather than from a terminal.
6. **Later:** other AI providers, recurring runs, usage history.
