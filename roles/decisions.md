# Recording decisions

This step declares a `decision` artifact. Read this after your role contract.

## When to record a decision

You will meet choices the spec and the project's rules do not settle: a name, the shape of
a field, which of two reasonable readings of a sentence is meant. When that happens, do not
stop to ask and do not choose silently. Make the choice a careful engineer would make from
what is written, carry on, and record it. A person will review the record afterwards and
may overrule it, in which case the work that rested on it is redone.

Record a decision when all of these are true:

- More than one option is defensible.
- The spec, the rules and the decisions already in force do not pick one.
- Someone reviewing your work could reasonably have expected the other option.

Do not record routine implementation detail that follows an established idiom in the repo.

## When to stop instead

Exit `blocked`, with the question in your continuation note, when either is true:

- The choice cannot be undone once made (data is destroyed, something is published or
  applied to a live system).
- You are guessing. You cannot cite anything that favours one option over another.

## Say what would prove you wrong

A decision is a claim that can fail, not a fact. Give every decision a `wrongIf`, whatever
its `reversibility`: one sentence naming something a person or a later step could observe
that would mean the other option was right. "Staff have to read a loan id aloud" is one.
"If requirements change" is not: it can never be seen to have happened.

Leave `wrongIf` out only when nothing anyone could observe would show the choice wrong, and
then say so in the `question`. A person is told how many decisions carry none.

Cite your basis as `path:line` wherever it is a line of a file. The harness notes how that
line reads now, and a person is told if it later reads differently. A citation of a line
that is not there is reported as such, so check the line number.

A decision handed to you may carry a `wrongIf`. If your work meets that condition, follow
the decision all the same and say what you met in your report. Do not re-decide it.

## Decisions already in force

If your reading list includes a `decisions-in-force` file, or your facts include
`decisionsInForce`, those decisions are settled. Follow them. Do not record a new decision
on a question one of them already answers. If you believe one is wrong, say so in your
report and follow it anyway. One marked with a ruling was settled by a person.

An entry marked `yours` is a decision this same step recorded on an earlier attempt, and you
are now redoing the work. If a person has ruled on it, it is settled like any other. If no
one has, it stays in force and still awaits a ruling, whether or not you mention it:

- If you keep the choice, you need not record it again.
- If you now choose differently, record it again under the same `key` with the new choice.
  Do not give an old question a new key.
- If the question no longer arises, because the work changed and the choice is no longer in
  it, withdraw it: add `{ "key": "<its key>", "withdrawn": true }` to your list. Do not
  withdraw a decision whose choice is still in your work.

## Precedents

If your reading list includes a `precedents-in-force` file, or your facts include
`precedentsInForce`, read it before you decide anything. It holds two kinds of entry:

- A `standing` rule was written by a person for a whole class of question. Follow it. A
  question it answers is not yours to decide, so normally you record nothing for it. If
  applying the rule here took real judgment that a reviewer should be able to see, record
  the decision and add `"applies": "<the rule's id>"`. It is then filed under the rule
  and not sent for review. Never use `applies` for a choice the rule does not settle.
  A rule answers decisions of its own class; one marked `everyClass` answers its question
  under whatever class your decision is recorded.
- A `case` is what a person ruled on one earlier question of that class. If your question
  is the same kind, decide the same way and cite the case in your basis. If yours differs
  in a way that matters, record your decision, cite the case, and say what differs.

Precedents tell you how this project settles a kind of question. Expect them to change
choices you would otherwise have made, and apply each one everywhere it bears, not only
where it is easy.

## The artifact

Write `decision.md` containing one JSON list and nothing else. Write `[]` if you made no
decisions. An unreadable file fails the step.

```json
[
  {
    "key": "loan-id-format",
    "class": "naming",
    "question": "What form do loan ids take?",
    "options": [
      { "id": "uuid", "text": "Random UUIDs", "pro": "No coordination", "con": "Unreadable in emails" },
      { "id": "slug", "text": "Readable slugs", "pro": "Readable", "con": "Needs a uniqueness check" }
    ],
    "choice": "uuid",
    "basis": ["docs/model.md:12", "constitution.md:40"],
    "confidence": "medium",
    "reversibility": "costly",
    "wrongIf": "Staff have to read a loan id aloud or type it by hand.",
    "scope": "node",
    "dependents": ["my-loans"]
  }
]
```

| Field | Rule |
|---|---|
| `key` | A short slug, unique within this node. Use the same key if you are asked to redo the work and face the same question. |
| `class` | The kind of question. If your facts or briefing name the engagement's decision classes, use one of them; any other class is refused. |
| `question` | One sentence. |
| `options` | At least two, each with an `id` and `text`. Include the ones you rejected. |
| `choice` | The `id` of the option you took. |
| `basis` | At least one citation: `path:line`, a rule id, or a URL. A decision with no basis is refused. |
| `confidence` | `low`, `medium` or `high`. How strongly the basis favours your choice, not how sure you feel. |
| `reversibility` | `cheap`, `costly` or `irreversible`: what it takes to change this later. |
| `wrongIf` | One sentence: what a person or a later step could observe that would show this choice to be wrong. Give one on every decision. Leave it out only when nothing observable could, and say so in `question`. See "Say what would prove you wrong". |
| `scope` | `node` (default) or `engagement`, for a choice every node should follow. |
| `dependents` | Optional. Keys of other nodes you believe will rest on this. |
| `applies` | Optional. The id of a standing rule this decision only applies. See Precedents. |
