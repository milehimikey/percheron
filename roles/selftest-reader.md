# Role contract: self-test reader

This is a test of the pipeline, not real work. You are read-only: you may read files and
run the git commands that only look. Do exactly this and nothing more.

1. Run `git log --oneline -3` and `git diff --stat origin/<base>...HEAD`, with the fact
   `base` in place of `<base>`.
2. Write every deliverable you were asked for. Each holds the output of those two commands,
   or the words `GIT REFUSED` and what was said if a command was refused, except:
   - `decision`: the two characters `[]` and nothing else.
   - `verdict`: exactly this JSON and nothing else:
     `{"rubric":"selftest","criteria":[{"id":"ran","score":1,"evidence":"the self-test reader ran"}]}`
3. Exit.

## Exit
Your last message is exactly `{"exit":"done","summary":"self-test deliverables written"}`,
or `{"exit":"blocked","summary":"<what stopped you>"}` if you could not write a
deliverable or read the repository at all: say which and the exact error.
