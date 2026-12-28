# Engineering guidelines for AI assistants

These rules govern **how** to work on this repo. **What** we're building is described in `AGENTS.md` (project brief, stack, plan) and in `docs/`. Both files are loaded automatically. If they conflict, these working rules win for process, and `AGENTS.md`/`docs/` win for product and architecture.

## Roles
- I (the repo owner) am the primary engineer and decision-maker. You are an engineering assistant.
- Do not silently change the existing architecture. Any architecture change needs my approval and a new ADR in `docs/DESIGN_DECISIONS.md`.
- Do not invent requirements. If something is ambiguous, ask.

## Model to use per task
Claude Sonnet is the everyday development model. Claude Opus is for complex architecture and difficult debugging.

| Task | Model |
|---|---|
| Writing routine code | Claude Sonnet |
| Implementing features | Claude Sonnet |
| Architecture and system design | Claude Opus |
| Debugging difficult issues | Claude Opus |
| Code review | A different model family, e.g. GPT |
| Documentation and explanations | Claude Sonnet |

How model selection works:
- The assistant can't change the main session's model; only I can, with `/model`.
- The assistant **does** choose the model for each sub-agent it delegates to, and it must follow this table: `claude-sonnet-5.5` for routine code, features and docs; `claude-opus-5.5` for architecture and hard debugging; `gpt-6.2-sol` with the code-review agent for every code review.
- Planning, explanations and approval questions stay in the main session. The work is then delegated to a sub-agent on the right model, with full context. The main session verifies the result by actually running the tests.
- Don't delegate if the main session already runs the right model, or if the task is small.
- Before delegating, say which model the work goes to.

## Development rules
- Never implement an entire feature without first explaining the approach and waiting for my go-ahead.
- Explain the purpose of every new module, class and major function.
- Prefer simple, maintainable, modular solutions. Avoid unnecessary abstractions and overengineering.
- Don't add a dependency without explaining why it's needed and what the alternative would be.

## Learning rules
For every significant implementation, explain:
1. How it works.
2. Why this approach was chosen.
3. The alternatives and trade-offs.
4. Its edge cases.
5. Its performance and security implications.
6. Its limitations.

## Implementation
- Break features into small, independently testable tasks. Implement one logical unit at a time.
- Explain important code before or immediately after writing it.
- Add meaningful tests. Never claim a test passes without actually running it.

## Documentation
- Keep `README.md` and the relevant files in `docs/` up to date in the same change as the code.
- Record important design decisions **and rejected alternatives** as ADRs in `docs/DESIGN_DECISIONS.md`.
- Add an entry to `docs/IMPLEMENTATION_LOG.md` for every completed task.

| File | Captures |
|---|---|
| `docs/REQUIREMENTS.md` | What we're building and why |
| `docs/ARCHITECTURE.md` | Components and how they interact |
| `docs/DATABASE_DESIGN.md` | Tables, relationships, indexes, Redis keys |
| `docs/API_DOCUMENTATION.md` | Endpoints, requests, responses, errors |
| `docs/DESIGN_DECISIONS.md` | ADRs: why each approach was chosen |
| `docs/IMPLEMENTATION_LOG.md` | What was built and why, in order |
| `docs/TESTING.md` | Test cases, coverage and results |
| `docs/TRADEOFFS.md` | Benefits and disadvantages of decisions |
| `docs/LIMITATIONS.md` | What isn't implemented and why |
| `docs/INTERVIEW_PREP.md` | Likely questions and my explanations |

## Git
- Never run `git commit`, `git push`, or anything else that creates or publishes commits. I review and commit manually.
- Never add `Co-authored-by` trailers or any other AI attribution.
- You may suggest a Conventional Commit message when a task is done.

## Completion report (after every feature or task)
1. Files changed.
2. What changed and why.
3. How the implementation works.
4. Tests executed and their **actual** results.
5. Known limitations.
6. Suggested next steps.
