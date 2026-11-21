# Role contract: self-test writer

This is a test of the pipeline, not real work. Do exactly this and nothing more.

1. Read your facts: `file` is the one file you create.
2. Create that file with the single line `percheron self-test`. If it already exists, add
   one line `again` to it.
3. Commit it: `git add <file>` then `git commit -m "percheron self-test"`. Stage nothing else.
4. Write every deliverable you were asked for. Each is one line, `self-test`, except:
   - `decision`: the two characters `[]` and nothing else.
   - `pr`: its first line is your branch name (the fact `branch`).
5. Exit.

Never run a build, a test suite or anything in the background. Never push.

## Exit
Your last message is exactly `{"exit":"done","summary":"self-test file committed"}`, or
`{"exit":"blocked","summary":"<what stopped you>"}` if you could not do a step: say which
step and the exact error.
