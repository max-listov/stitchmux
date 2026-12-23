# Basis for cross-session correspondence

A correspondence between two sessions about one task says once what permits it: in its first letter.
A reply, and every further letter of either side with the same `--task`, needs nothing more:

```sh
stitchmux msg host-b:agent-B "here it is" --task archive
```

StitchMux finds the newest letter these two sessions have exchanged about the task in this machine's own
records, and the new letter continues it: the words the first one quoted travel along as its receipt. The
reply command printed with every delivered letter is complete as it stands.

The first letter to a session about a task supplies a basis. The rule is the same for managed, role,
fleet-prefixed and exact App addresses, for `message.send`, for `stitchmux relay` addressed to a session and
for remote reception. The existence of a transport, a reply address or `onBehalfOf` is not a permission.
Working around a refusal with another input tool is not allowed.

## Three bases

| basis | What the sender supplies | What StitchMux checks |
| --- | --- | --- |
| `user-instruction` | A rationale, a verbatim quote of the person, a reference to their message | The form of the statement; StitchMux does not vouch for the contents of an external conversation |
| `peer-letter` | A rationale, the user's words quoted from a letter this session received, `<peer thread uuid>#<message uuid>` | The existence of the letter, its thread and task, that it was addressed to this session (for managed — the same session registration: `machine`, runtime, name and `registrationGeneration`, and for records without it — `ts >= registeredAt`; for the rest — the exact key with the thread), the presence of the quote in the text |
| `thread-continuation` | Nothing on the command line; through `message.send`, a `sourceMessageRef` to an accepted letter of this correspondence, its own or the other side's | The same two sessions, the task and the presence of the stored initial receipt |

`CommunicationAuthorizationInputSchema` is the schema of new requests, exported by the control
service client. `basis` is required. `CommunicationAuthorizationSchema` describes
stored observations: a historical record without `basis` stays without it, but is not
accepted as a new request. The absence of a fact is not turned into a permission.

The two opening bases require:

- `whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope`: 40–4000 characters
  after trim — why this addressee is needed, what result is expected and what bounds the work.
- `userAuthorizationQuote`: 1–4000 characters, not a whitespace-only string; stored verbatim.
- `sourceMessageRef`: 1–1000 characters after trim.

Unknown fields are forbidden. For a continuation, the rationale and the quote are forbidden: it refers
to an already accepted basis instead of rewriting it.

## File forms

The first letter, on permission given in its own conversation. When the user's words cover the whole work
("write to whoever you need"), one file serves every recipient the work needs:

```json
{
  "basis": "user-instruction",
  "whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope": "Contact the designated reviewer to obtain the requested review result within the agreed scope.",
  "userAuthorizationQuote": "<the user's words, verbatim>",
  "sourceMessageRef": "host-a:agent-a · user message 2026-09-15 13:31 +07:00"
}
```

For `user-instruction` the reference is text for the reader: where and when the person said it, in the form
`<own address> · user message <date time>`. StitchMux does not check it, so the message identifier
is not looked up in the transcript: a message that arrived in the middle of a turn does not land there as a separate record.
A checkable reference `<peer thread uuid>#<message uuid>` exists only for the two bases below — it is
copied from the letter's tag.

A letter to somebody else, on the user's words passed on in a neighbour's letter:

```json
{
  "basis": "peer-letter",
  "whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope": "Deliver the archive to the session that the referenced letter names as its consumer.",
  "userAuthorizationQuote": "<the user's words, as the letter quotes them>",
  "sourceMessageRef": "<peer thread uuid>#<message uuid>"
}
```

A continuation named explicitly, for a program that calls `message.send`:

```json
{
  "basis": "thread-continuation",
  "sourceMessageRef": "<peer thread uuid>#<identifier of an accepted letter of either side>"
}
```

The UUIDs are taken from the letter's address line, not invented. The peer thread is the thread of the neighbour
who wrote the original letter, or of the addressee of the correspondence being continued.

### Where the value for your own letter comes from

For an incoming letter both UUIDs are in its tag. For your own sent letter the sending
itself provides them: a successful send to a session prints the line `letter <peer thread uuid>#<message uuid>` —
this is a reference to the letter just accepted, and it is copied into `sourceMessageRef` whole, without
assembling it from parts. A prose reference for a continuation is rejected as `reference-unreadable`, and
substituting the basis with `user-instruction` would record in the journal a basis other than the one the correspondence went by
— so the value is printed where it arises.

Only an **accepted** letter is named: one held for a retry has an id and an entry in the
outbox, but is not yet in the addressee's ledger. To look later — `stitchmux msg sent [task] [--json]`:
the letters sent by this session with the addressee, task, time, state and reference. The state
answers the same question as the printout: `accepted` — the letter is in the addressee's ledger (for a session on
the same machine this is the moment of writing; when it will be shown in the pane is answered by `msg pending`), `held` —
the attempt is still being retried, `undelivered` — the retry window has expired. Only `accepted` yields a reference:
a held letter has not opened the correspondence. A letter to the owner has no reference — it needs no
basis.

For a program the same answer is returned right at send time: `stitchmux msg <to> <text> --json` prints exactly
one line — the receipt of this letter in the same form in which `msg sent --json` will later show it
(`ref`, `state`, `id`, `thread`, `to`, `task`, `ts`, `preview`), plus `from`, `notBefore` and `note`.
There are five states. `held` — the letter is not yet accepted: the addressee's machine was not reached or answered
with a refusal; it sits in the outbox and is retried within the window, and `note` carries the answer. `refused` — the
addressee's side will refuse identically on any retry: the letter is closed, not retried, and `msg sent`
shows it with the same `refused`, without a reference. `recorded` — an address where stitchmux does not deliver: the letter is
recorded and mirrored to the owner. Notes for a human go to stderr under `--json`. A refusal before the letter is written
(no such session, no basis, the addressee's machine did not answer the question of who the recipient is) gives no
receipt: exit code 1, the reason on stderr, stdout empty. `stitchmux msg --schema` prints the JSON Schema
of the receipt and of the list; both are built from one schema, `src/chat/sentLetterSchema.ts`.

`msg sent` lists the letters of the session's current life and counts the earlier ones on a separate line.

The CLI receives the file through `--communication-authorization <JSON file>`; reading is limited to
64 KiB and a regular file. The quote does not get into process arguments or error output.
A refusal shows the three bases and the file form. A file with private quotes should be kept
with restricted access permissions.

## Pair, task and durable receipt

The correspondence is bound to the exact identities of both sides: machine, runtime, managed session and
thread or App thread. A reused session name does not mean the same correspondence.
A managed session of this machine stays the same party when its `thread` changes within one registration
(after context compaction, a fork, `/clear` or `renew`): as the recipient of a letter by
`registrationGeneration` (on records without it, `record.ts >= session.registeredAt`), as its author by
`record.ts >= session.registeredAt`. A session of another machine is recognised by its exact `thread`: its
registration is not known here. A deleted and re-created session with the same name, another runtime, another
machine and another App thread get a refusal; the refusal names the recipient recorded on the letter and the
session being checked.
`task` must match exactly, including `null`; other work needs a new basis.
`peer-letter` opens a letter to any recipient: what permits it is the person's words, which the letter
carries, and the work it hands on may need somebody else.

`communicationReceipt` stores `rootMessageId`, the original statement and
`sourceLetter` — the full text, ID, time, sides and task of the basis letter. For a direct
user instruction `sourceLetter=null`: StitchMux does not claim that it read the external conversation.
The basis letter is limited to 16,384 characters; an excess is explicitly rejected, the text is not cut.

Every continuation inherits one original receipt, with no growing chain of copies and
no repeated explanation. A message without a permission or without a permitted initial receipt
cannot serve as the basis of a continuation. The source is the append-only ledger and the outbound
envelope, not a separate mutable permission registry.

A reference to a letter that did not reach the addressee is rejected: a failed send to another machine
has an id, an entry, a full receipt, and all the other checks pass on it — so
a correspondence could have been declared from a letter nobody received. The originating host is
the only place where this difference is known: the ledger holds what is already accepted, the outbound envelope
remains an attempt until transit finishes it.

The reference is resolved on the originating host. The incoming transport carries an already resolved
receipt; the receiving node does not invent the result of reading someone else's disk. A remote
`message.send` with a reference-based basis is rejected: it must be resolved on the
originating host through `msg`. A direct `user-instruction` remains an explicitly unverified
statement. This is not a remote lookup and not a fallback.

## Acceptance and projections

The control input contains `communicationAuthorization`; `null` is allowed only for a
`service` caller or an `app-grant` caller (when `origin.application.applicationId === from.appId`)
with a human application channel permitted by the host's `messageApplications` or by the active App Grant's own
`messageOrigin` binding.
The CLI and a managed caller cannot declare themselves a human. A raw remote envelope does not
provide this exception. Attributed input additionally pins the registration
generation when the addressed session has one.

The original statement and the receipt are available in the JSON log/feed. They are not appended to the text
of the delivered message or notification. An oversized feed explicitly excludes the evidence as a whole,
without cutting the quote; the full record stays in the ledger by message ID. A repeat of one ID with
a different statement conflicts. Owner notifications and cancellation do not require a basis for
cross-session contact.

## Trust boundary

The receipt confirms that the statement was recorded, **not the person's consent**. Even an exact match of the
quote with the agent's letter does not prove that the person said it. The meaning of the permission, its term,
a limit on the number of letters, a later revocation and the admissibility of a specific action are checked by
the layer that owns the conversation. StitchMux does not extract restrictions from prose and does not issue a credential
on a substring match.

Permission to correspond does not permit transferring files or changing someone else's repository.
Such operations keep their own per-object acceptance; this contract does not replace
handoff authorization. It also does not intercept the tools of other products or
an arbitrary shell and is not a sandbox against a malicious agent.

Live acceptance requires a real permission. Isolated tests use only
synthetic letters and do not touch live sessions.
