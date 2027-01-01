# baton

A notebook of projects, tasks and notes that you and Claude share.

You use it in a browser, on a computer or a phone. Claude uses it over MCP, from
the Claude apps and from Claude Code on any of your machines. Both see the same
thing: what there is to do, what is being worked on, what is stuck, and what was
found out along the way.

It does not start work on its own. See [What comes next](#what-comes-next).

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

**Claude Code on a machine.** In a checkout of this repository, once per machine:

```bash
npm link
```

On the website, Settings → Add machine gives you a `baton setup` command to run
there. Then, inside each project's folder:

```bash
baton link
```

That adds Baton to Claude Code for that folder only, in your own config and not
in the repository. If you keep several accounts apart with `CLAUDE_CONFIG_DIR`,
pass `--config-dir` once for each. The folder's path is never sent to Baton.

## Who can do what

| | Gets in with | Can |
| - | - | - |
| You | A passkey, in the sign-in app | Everything, on the website |
| A Claude app | OAuth, which you allow in the sign-in app | Read and change projects, tasks and notes |
| Claude Code on a machine | That machine's token | The same |

- Signing in lives in a separate app, Doorman, that your other tools can share. Baton keeps
  no passkeys, and asks that app about each visitor at most once a minute. If it
  is down you cannot get in, but your machines still can.
- Nothing Claude or a machine holds opens the website. That is what will let releasing unattended work
  belong to you alone.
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
| `src/machine/cli.ts` | The `baton` command |

```bash
npm test
```

## What comes next

Agreed, and not built:

1. **Prove the hard part.** A Claude Code run hits something it may not do, you
   allow it from your phone, and the same session carries on. Runs use
   `--permission-mode auto --permission-prompts none`, so nothing ever prompts;
   what is unproven is resuming with permission for just the blocked command.
2. **Runs.** One Claude session over one or more tasks, with an instruction, a
   machine, an account and a model. You release a run on the website with a
   passkey, which signs all of it. It cannot be done over MCP. Anything that
   stops a run reaches you as one notification, answered on the website.
3. **A launcher on each machine**, which checks for released runs, verifies the
   signature itself and starts Claude. The Windows desktop first, then the Macs.
   Git projects run in a separate worktree, others from a copy.
4. **Later:** other AI providers, recurring runs, usage history.
