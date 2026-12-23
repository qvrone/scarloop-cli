<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/header-for-dark-mode.svg">
    <img alt="Scarloop" src="docs/header-for-light-mode.svg" width="760">
  </picture>
</p>

Scarloop is a coding agent for your terminal. You say what you want. An AI does the work in your project folder.
Rules decide each step, and Scarloop checks that each step really happened.

It runs on your own computer. You bring your own AI model. No account and no server are needed.

> **Early version, not for real projects with secrets yet.** Everything here was tested on Linux with a stand-in AI that
> plays back fixed answers. It has never been tried with a real AI model or on a Mac. Known faults are listed under
> [What doesn't work yet](#what-doesnt-work-yet).

## What makes it different

- **It reasons with rules first.** The AI writes down what "done" means as a small set of rules. Scarloop plans with rules
  too, and can tell you why a step is there (`/steps <task>`, then `why <line>`).
- **Teams of different AIs.** One task can use more than one AI: helpers, a swarm that tries several answers, or the
  Claude Code or Codex you already have on your computer (`/connect claude`, `scarloop agents run`).
- **A signed record.** Every step goes into a record signed on your computer. `scarloop audit verify` shows if anyone changed it.
- **Commands run in a locked box.** A command cannot read your secret files, write outside the project or use the
  network unless you allow it.
- **Undo.** `scarloop undo` puts back the files the AI edited in a run (not what a command changed).
- **Learning that has to prove itself.** It can learn a lesson from a failed task, and keeps it only if a second try goes
  better. Learning by itself is **off** unless you switch it on.

## Install

You need [Node.js](https://nodejs.org) 22 or newer, [Rust](https://rustup.rs) and git, on Linux or macOS.

```sh
git clone https://github.com/qvrone/scarloop.git
cd scarloop
./install.sh
```

This builds everything on your computer and puts the `scarloop` command in `~/.local/bin`. It downloads the open source
packages it needs from npm and crates.io, and contacts no other server.

To take it away again, delete `~/.local/bin/scarloop` and the folder `~/.scarloop` (your settings and records are in there too).

## First run

Connect a model. Any server that speaks the OpenAI format works, for example one on your own computer:

```sh
scarloop connect http://127.0.0.1:11434/v1 --model <model name>
```

Or use a hosted model. You type the key once, and it goes into your computer's keychain:

```sh
scarloop login anthropic
```

Then go to your project and start:

```sh
cd my-project
scarloop
```

<p align="center"><img alt="The start screen of Scarloop in a terminal" src="docs/start-screen.svg" width="720"></p>

Type what you want, or `/help` to see every command. No sign-in is asked for.

On a Linux computer with no working keychain, give the key in the environment instead (`ANTHROPIC_API_KEY`, `SARVAM_API_KEY`
or `OPENAI_COMPAT_API_KEY`). The last one is for your own model server and is only sent there when you say so:
`scarloop connect <address> --env-key`.

One task without the interactive screen:

```sh
scarloop run "add a test for the parser"
```

## Useful commands

| Command | What it does |
| --- | --- |
| `/plan` or shift+tab | Choose how freely the AI may act: by itself, ask first, or read only |
| `/goal`, `/gate` | Keep one goal until it is done; name tests that must pass first |
| `/steps <task>` | See a plan made by rules before anything runs |
| `/checkpoints`, `/restore` | Saved points, and going back to one |
| `/remember <words>` | Save something for next time |
| `/compact` | Shorten a long chat |
| `scarloop agents` | See running and saved sessions |
| `scarloop mcp add` | Add an outside tool server (MCP) |
| `scarloop doctor` | Check the setup |

## What doesn't work yet

**Faults to know before you use it**

- **Real AI models and macOS:** never tried. Everything below was seen on Linux with a stand-in AI.
- **Stop does not stop everything.** When several helpers run at once and you press stop, commands that were already waiting
  can still start and run to their end.
- **Model keys:** earlier tests found rare ways for a key in the environment to reach another model server than the one it was
  given for. The ways we know of are closed, but nobody else has checked that fix yet. Use a key you can replace.
- **New files at the top of a project on Linux:** in a folder that holds a `.git` folder or a secret file such as `.env`,
  a command cannot add a new file or folder directly at the top. So `npm install` cannot make `node_modules` there and a
  build cannot make `dist` ("Permission denied"). Inside a folder that is already there it works. The AI's own file tools
  are not affected.
- **Git on Linux:** the AI can read git (status, diff, log) but cannot commit. Commit yourself.
- **Secret files on Linux:** On Linux, while a sandboxed command runs, it can read a secret file that another program creates in a folder the command may write to, until that run ends. Do not create or download keys in the project while a command runs.

**Limits**

- **Linux** needs a kernel of version 6.2 or newer with Landlock on. **Windows** is not supported.
- **Package installs:** the AI's own command to add packages from the internet needs your yes, and has not been tried
  against the real npm registry.
- **Screen control and web pages:** controlling Mac apps, reading web pages in a browser and sign-up help are here but
  not tested.
- **Ask-first mode** can ask about a command that the rules then refuse.
- **`/notes`** asks the AI for the list, so it costs a model call. **`/cost`** shows tokens, not money.
- **Signing in** (`scarloop login --api …`) is for a Qvrone server. There is no public one. You don't need it.
- **`scarloop update`** needs a release address, and none is set.

## Build and test

```sh
npm ci --ignore-scripts
npm run build             # the terminal program and its engine
npm run build:sandbox     # the locked box for commands (Rust)
npm run stamp-bench       # about 2 minutes; a few tests need its result
npm test                  # about 400 test files; takes 15 minutes or more
npm run test:sandbox
```

Some tests need a Mac, a browser, a keychain or an extra program, and fail or are skipped without it.
[TESTS.md](TESTS.md) lists the result of the last full run.

| Folder | What is in it |
| --- | --- |
| `packages/scarloop-cli` | The terminal program |
| `libs/agent-runtime` | The engine: rules, checks, reasoning, memory, model connections |
| `crates/scarloop-sandbox` | The locked box for commands |
| `crates/scarloop-index`, `crates/scarloop-logic` | Code search and a fast rule engine |
| `infrastructure/browser-runner` | The small browser helper |

## Help, safety and licence

- Found a safety problem? See [SECURITY.md](SECURITY.md).
- Want to help? See [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md).
- Licence: [Apache-2.0](LICENSE). Parts from others: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

Scarloop is made by Qvrone. Claude, Codex, Gemini and other names belong to their owners.
