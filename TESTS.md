# Last full test run

23 December 2026, on Linux (Debian, x64, Node.js 22), with a stand-in AI, as root, in a clean copy of this repository.

- **Passed:** 5,425
- **Failed:** 106
- **Skipped:** 96

Three test files were run again after the full run, and their second results are counted here:

- `effort`: the test itself was corrected.
- `front-chain-bench`: it needs about 7 minutes and ran out of time beside the others.
- `symbolic-selfcheck`: it needs a fresh `npm run stamp-bench` when another test has built the program again.

The failing tests were compared one by one with the same tests in the repository this was made from: none of them is new.
Most of them need something that computer did not have: a Mac, a browser, a real keychain or a normal (not root) user.
Its git was also behind a safety program that these tests cannot start, so the git tests in `rust-git` fail there. Saving to
git from inside the locked box on Linux is a known fault of this version (see the README).

The locked box for commands has its own tests (`npm run test:sandbox`): 69 passed, 0 failed.

| Test file | Failed |
| --- | --- |
| `browse-follow` | 8 |
| `browse-host` | 13 |
| `browse-runner` | 12 |
| `builder-request` | 1 |
| `builder-s5` | 1 |
| `claude-code-like` | 1 |
| `desktop-gateway` | 1 |
| `env-set` | 14 |
| `file-tools-project-root` | 1 |
| `front-chain-capture` | 2 |
| `front-chain-meta` | 2 |
| `governed-run` | 1 |
| `job-steps` | 2 |
| `job-stuck` | 1 |
| `job-unit` | 1 |
| `live-tui-pty` | 1 |
| `monitor` | 1 |
| `nesy-rehearse` | 3 |
| `release` | 10 |
| `rules` | 2 |
| `rust-git` | 6 |
| `site-memory-s1a` | 1 |
| `site-observe-adapter` | 3 |
| `site-observe-own-host` | 3 |
| `site-observe-runner` | 7 |
| `skills` | 2 |
| `solver-mcp` | 1 |
| `steps-runner-sabotage` | did not finish |
| `symbolic-caps` | 1 |
| `symbolic-hiding` | 1 |
| `world` | 1 |
| `world-model` | 2 |
