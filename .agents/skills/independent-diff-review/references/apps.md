# Apps review requirements

Use the reviewed repository's `AGENTS.md` and the procedures at that revision. These paths are relative to the Apps repository, not this skill's installation directory:

- Stateful changes: `.agents/skills/stateful-workflow-review/SKILL.md`.
- Authority, layer ownership, or durable handoff changes: `.agents/skills/architecture-boundary-review/SKILL.md`.
- Behavioral readiness: `.agents/skills/stateful-workflow-review/references/test-evidence.md`, including when no stateful review is otherwise needed.

For code changes, perform the main skill's readability and existing-pattern review and include its separate verdict. Assess local cleanup within the touched flow and check copied patterns against the actual behavior and ownership contract. This check applies during discovery too; it does not turn discovery into behavioral readiness.

For new or changed RPC reads, inspect actual destinations, activation, stopping conditions, cadence, and full request fan-out using `docs/architecture.md#rpc-activation-and-cadence`. Follow normal routing and public fallback when upstream or the user's server is unavailable; client roles alone do not establish public access. Follow real listeners and consumers; check duplication, cache reuse, overlapping work, retries, and growing collections. Inspect added or removed public requests per action/trigger and at the expected cadence, with comparable before/after per-connection profiles for affected public paths. Separate public traffic from upstream/user-operated traffic, startup from idle and active work, and dev from production cadence. Unexplained public load or missing affected-path evidence remains a readiness gap; a local routing model or existing high traffic does not establish public headroom. Use existing behavioral tests for changed scheduling rather than adding a profiling framework or mock-call checklist.

Apply readiness gates when completing a behavioral implementation or giving a readiness verdict. A requested discovery pass remains a discovery pass and must state that readiness was not assessed. Stateful and architecture reviews still apply wherever the repository requires them; an effort cap does not waive those obligations.

The same independent reviewer can perform the applicable reviews. Reuse its source traces and decisive test evidence. Follow repository requirements for real persistence and production boundaries, producer coverage, observable or durable assertions, and failing-before/passing-after regression evidence. Do not count mock wiring or Storybook states as behavior proof. Report `Test evidence: PASS/BLOCKED` with the decisive scenario and boundary only after inspecting the evidence; missing or skipped required checks remain unfinished.

For bounded historical discovery, use relevant probes without claiming these gates passed. Do not load a newer procedure as evidence of an older revision's product contract.

## Apps boundary probes

Select only cases supported by the changed workflow. Use these to build the independent counterexample ledger, not as a demand for a new test for every row.

| Changed boundary                              | Concrete reviewer task                                                                                                                                                                                                                                                        |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Quote or financial display                    | Trace the production Vue input/selector through the real calculation to the runtime or service quantity it represents. Check refunds, partial history, and known holdings against that contract; a correct helper with a different input does not prove the displayed amount. |
| Transaction roles                             | Trace the actual wallet selectors and effective signers when the holder, operator, recipient, or funding wallet can coincide. Establish who submits each approval and what makes the visible pending state end.                                                               |
| Import or historical reconstruction           | Read a supported older event/storage producer and the actual normalizer. Verify the fixture has that shape, including genuinely absent fields; an older timestamp on a current event does not establish old-schema support.                                                   |
| Concurrent refresh or replay                  | Name every published domain owner. Follow a completed sibling read followed by a delayed failure, and older replay after newer live state where supported. Check visible and durable state at the coherent publication boundary.                                              |
| Desktop HTTP, native services, or permissions | Follow the installed native/IPC boundary, response headers and body, cancellation, timeout, and caller identity where changed. A resolved fetch or Docker Desktop run does not establish body completion or native Linux file access.                                         |
