# Safety problems

Please don't open a public issue for a safety problem. Write to **developer@qvrone.com** instead.

Say what you did, what happened and which version you used (`scarloop --version`). Never send real keys or private files.

The parts we care about most:

- a command that gets out of the locked box, or reads a secret file
- a step that runs without the rules having allowed it
- a changed record that `scarloop audit verify` still accepts
- a key that shows up in a log, a file or a message

Scarloop is an early version. Don't rely on it as your only protection.
