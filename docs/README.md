# percheron documentation

percheron drives a graph of work nodes to completion with agents. Each node runs a bounded,
evidence-gated loop. Humans sit in the graph as gates that park a node until they act.

Read in this order if you are new:

1. [Concepts](concepts.md). The three layers (harness, loop, graph), where each percheron
   piece lives, and the vocabulary the other pages use.
2. [Walkthrough](walkthrough.md). Set up an engagement on a real repo, run it, clear a
   gate, handle an escalation, stop and resume.
3. [Operations](operations.md). Reading the log, the ledger and the evidence; guards and
   budgets; what to do when a node escalates; troubleshooting.
4. [Spec reference](spec-reference.md). Every field of `engagement.yaml` and the rule the
   validator applies to it.
5. [Roles](roles.md). The implementer, reviewer and critic contracts, what an agent is
   told, and how to write a role of your own.
6. [Extending](extending.md). The provider, adapter and observer contracts.
7. [Enterprise options](enterprise-options.md). What would change when an organisation
   runs percheron: Bedrock for the model credential, Fargate or AgentCore for sandboxes.
   Recorded, not built.
8. [Benchmark: toolshed, October 2026](benchmark-toolshed-2026-10.md). The first real
   run, on a laptop, with numbers and what it changed.
9. [Benchmark: a cloud machine, November 2026](benchmark-toolshed-2026-11.md). The same
   five slices again on one AWS machine, then a new feature of seven slices.
10. [The formal model](model.md). What the controller may do, written in TLA+ and checked
    by machine, against itself and against recorded ledgers; and what that found.
11. [Releasing](release.md). How a version reaches npm: staged by CI under trusted
    publishing, approved by a person with 2FA, and the one-time setup on npmjs.com.

Version: these pages describe percheron 0.0.7. The spec format is `0.2` and will change.
