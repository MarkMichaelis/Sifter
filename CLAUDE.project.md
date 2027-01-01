# Project Orientation (Claude)

Sifter manages Gmail filters from plain-English email commands sent to the user's own `+sift` / `+sifter` address. It is a **TypeScript / Node.js** project, not C#/.NET: wherever the upstream `CLAUDE.md` mentions `dotnet`, xUnit or a solution file, use the overrides below. Project details, architecture and the invariants every change must preserve are in [`.github/instructions/project.instructions.md`](./.github/instructions/project.instructions.md); read it before changing code.

## Repository Structure (overrides / additions)

```
<RepoRoot>/
├── packages/
│   ├── core/          # Provider-neutral rules engine (no network calls)
│   │   ├── src/
│   │   └── test/      # Vitest tests
│   ├── ai/            # AiClient: Gemini and Claude on Vertex AI, prompt, output validation
│   ├── app/           # Application API: plan, revise, previews, sender invariants
│   ├── gmail/         # MailProvider interface, Gmail REST implementation, test fake
│   ├── sheets/        # RuleStore over a Google Sheet per account
│   ├── mcp/           # MCP tools over the application API
│   └── service/       # Cloud Run HTTP service
├── tests/fixtures/    # Anonymized, header-only newsletter fixtures
├── infra/             # Setup-GoogleCloud.ps1 (Google Cloud resources)
├── scripts/           # make_header_fixtures.py
├── docs/              # Plan, hosting guide, spec archive
├── Dockerfile         # Service container
└── package.json       # npm workspaces root
```

## Technology Stack (overrides)

| Layer | Technology |
|---|---|
| Language | TypeScript 5 (ES modules, `NodeNext`) — NOT C# |
| Runtime | Node.js 22 |
| Testing | Vitest — NOT xUnit |
| Validation | zod 4 |
| Hosting | Google Cloud Run, Pub/Sub, Cloud Scheduler |

## Essential Commands (overrides)

Replace every `dotnet build` / `dotnet test` / `dotnet format` instruction with:

```bash
npm ci              # install (once per checkout or worktree)
npm run typecheck   # build check: tsc -b across the workspace
npm test            # Vitest
```

Run `npm run typecheck` and `npm test` after every code change and fix every error before proceeding.

## Project-Specific Notes for Claude

- This repository is **public**. Never commit real email content, personal addresses, account or domain names, tokens or secrets. Accounts and domains are configuration only.
- Write the failing test first for any behaviour change, especially in sender identity, rule validation and Gmail query compilation; `packages/core/test/reviewFindings.test.ts` shows the pattern.
- Never weaken the safety invariants in `project.instructions.md` to make a test pass.
- `docs/phase-1-plan.md` is the only master spec, and GitHub issues are the backlog. Every PR that changes behavior updates the spec, new decisions go in its Decisions list with their reasons, and a feature issue closes only when its PR ships the code and updates the spec. See **The Spec and the Backlog** in `project.instructions.md`.
