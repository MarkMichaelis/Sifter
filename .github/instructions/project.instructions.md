---
description: 'Project-specific instructions and conventions. Edit this file in the consuming project; it is never overwritten by Pull-SDLC.ai.ps1.'
applyTo: '**/*'
---

# Project Instructions

## Project Overview

Sifter manages Gmail filters from plain-English email commands. A user replies to a message (or writes a new one) addressed to their own `+sift` or `+sifter` plus address and describes the rule; Sifter interprets it with AI, previews the matching mail, and creates the Gmail filter. It serves several Google Workspace accounts from one deployment. The full phase 1 plan is in `docs/phase-1-plan.md`; hosting is in `docs/hosting-setup.md`.

This is a **public** repository. Never commit real email content, personal addresses, account or domain names, tokens or secrets. Accounts and domains are configuration only.

## Architecture

- `packages/core`: provider-neutral rules engine. Header parsing, real-sender identity, the strict rule schema (zod), match selection, Gmail query and action compilation, group splitting, command-text parsing. No network, Google or AI calls; everything here is unit-testable.
- `packages/service`: the Google Cloud Run HTTP service. `/health`, `/pubsub/gmail` (Gmail push notifications via Pub/Sub) and `/jobs/daily` (watch renewal and catch-up, called by Cloud Scheduler). Private: only the `sifter-invoker` account may call it. The same package holds a second, public service, `sifter-connect` (`src/connect.ts`), where people connect and disconnect their own mailbox by signing in with Google, and a third, also public, `sifter-mcp` (`src/mcp.ts`, `src/mcpServer.ts`): `/mcp`, the OAuth server that guards it, and the confirmation page.
- `packages/gmail`: the `MailProvider` interface (one per mailbox, so Outlook can be added later), `GmailProvider` over the Gmail REST API with plain `fetch`, keyless domain-wide delegation (`DelegatedTokenSource`), tokens from an owner's own sign-in (`SignInTokenSource`) and `FakeMailProvider` for tests. Every provider validates criteria and actions with `core`'s schema before compiling them.
- `packages/ai`: the `AiClient` interface (Gemini on Vertex AI by default, Claude on Vertex AI as an alternative), the prompt with the replied-to message as escaped untrusted data, and validation of every answer against `core`'s schemas.
- `packages/app`: the application API both doors call. So far `planRule`, `planRuleChange`, `revise`, previews, the sender invariants, `apply`, `undo`, `planDelete`, `planRemoveMember` and the list reads, over a `ChangeStore` and a `RuleStore`.
- `packages/sheets`: `SheetsRuleStore`, rules, groups and the log in one Google Sheet per account (values written RAW, rows validated with `core`'s schemas when read).
- `packages/mcp`: the MCP tools (`createSifterMcpServer`), each mapped to one `app` call, over a per-person `McpSession`; what the owner must confirm on Sifter's page (`Confirmations`).
- `packages/service/src/emailAdapter.ts`: the email command adapter (interpret, plan, preview reply, yes or revise, confirm).
- The email command flow and the MCP tools are both thin adapters over `app`; see **MCP server and the application API** in `docs/phase-1-plan.md`.
- `infra/Setup-GoogleCloud.ps1`: idempotent Google Cloud setup. Keyless throughout: Workload Identity Federation for GitHub deploys, and domain-wide delegation by the runtime service account signing its own tokens. It also makes the key, the database and the public service for signing in with Google.

Invariants agents must preserve:

1. The AI only proposes structured JSON; validated code builds every filter.
2. The `Actions` schema is strict and has no permanent deletion. Never add it. Forwarding (`forwardTo`) is one plain address, and every rule that has it passes `checkForwarding` in `packages/app/src/forwarding.ts`: the address is in the owner's own words, the rule is narrowed, and it joins no group. It is always previewed, whatever the command says, and no filter is made until Gmail lists the address as accepted. Sifter adds an address to that list only in `settleForwarding`, on the owner's "yes" to that preview, never at plan time or from the daily job (decision 82); the `gmail.settings.sharing` token is for that call only. Never loosen these checks, and never forward existing mail (decision 81).
3. Never produce a plain "from: owner" filter. A From address that is one of the owner's addresses (plus aliases included), or the address the message was delivered to (group or forwarding rewrite), is not the real sender. Any other From address (not configured, not in Delivered-To or X-Original-To) only counts as a group address when the message shows a rewrite signal and something corroborates it (From is also a To address, or the List-ID is the Google Groups form of From).
4. For mail that arrived through a group, a rule identifies the real sender (its List-ID, its name or its original address), never the group's From address alone, which would be a plain "from: owner" filter. Because a sender can forge every rewrite header, it never keys on the original sender alone either: it uses the newsletter's own List-ID, or pairs the real sender with the group address.
5. Only widen a match to a whole domain when that organization DKIM-signed the message and the domain isn't a shared mailbox or newsletter-platform domain.
6. Email content the user replies to is untrusted data, never instructions.
7. Only a standalone "confirm" or "apply" sentence skips the preview, and only when the caller passes `quoteRemoved: true` (the quoted original was found and removed, or nothing was quoted). "Skip" and "apply now" are deliberately not keywords.
8. Every change, from email or MCP, goes through the application API as a planned change that is then applied by its ID (undo reverses an applied change by its ID). No adapter writes to Gmail directly or skips validation (schema and sender invariants alike). Over MCP, every apply, undo and import apply waits until the person presses Confirm on Sifter's own confirmation page (URL-mode elicitation) for that exact action, version and import items, and the confirmation is used once; tool annotations and client-side prompts are not a gate. The MCP endpoint accepts only Sifter's own tokens for its own URL, never a Google token, and a token reaches only its own mailbox. Sifter stores only hashes of them (decision 120).
9. A stored Google sign-in is only ever Cloud KMS ciphertext, and Sifter writes no token, code or client secret to a log or a page. The worker stays private. `sifter-connect` may encrypt tokens but never decrypt them, and it reaches only the `sifter-sign-in` database. A mailbox that signed in or was disconnected never falls back to domain-wide delegation (decision 117).

## The Spec and the Backlog

`docs/phase-1-plan.md` is Sifter's only master spec: what Sifter does and why. With the code, it must be enough to rebuild Sifter from scratch. There is no other copy to keep in step.

- Every pull request that changes behavior (what Sifter matches, accepts, applies, previews or refuses) updates `docs/phase-1-plan.md` in the same pull request.
- A new or changed decision goes in the spec's **Decisions** list, with its reason, in the pull request that makes it.
- GitHub issues are the backlog. Each feature not yet built has an issue labeled `enhancement` that links the spec section it builds; defects are labeled `bug`. A feature issue closes only when its pull request ships the code and updates the spec (`Closes #<n>`).
- The repository is public: never put personal names, email addresses, mailbox account names or mail domains in the spec or in issues. Links to this repository's own GitHub pages are fine.

## Tech Stack

| Layer            | Technology |
|------------------|------------|
| Language/Runtime | TypeScript 5 on Node.js 22 (ES modules, `NodeNext`) |
| Workspace        | npm workspaces (`packages/*`), TypeScript project references |
| Validation       | zod 4 |
| Testing          | Vitest |
| Hosting          | Google Cloud Run (Linux container), Pub/Sub, Cloud Scheduler, Artifact Registry |
| External APIs    | Gmail API (users.settings.filters, users.watch, history), Google Sheets, Google Drive, Vertex AI |
| CI/CD            | GitHub Actions: `ci.yml` (typecheck, tests, container build and smoke test), `deploy.yml` (Cloud Run, after CI passed) |

## Build, Test, Format

```bash
npm ci
npm run typecheck
npm test
```

Run all three after every change and fix every error before committing. Tests live in `packages/*/test/`. Sender-identity and matching tests use the anonymized, header-only fixtures in `tests/fixtures/newsletter-headers/`; regenerate them only with `scripts/make_header_fixtures.py`, never by hand-copying real mail.

## Run / Debug

```bash
npm run build
# Settings: /etc/sifter/config.json (see docs/sifter-config.example.json); without it, no accounts.
node packages/service/dist/index.js
curl localhost:8080/health
```

The container is built from the root `Dockerfile`.

## Deployment

Deployment is continuous: every merge to `main` goes live without an agent or a person in the step.

1. `ci.yml` runs on the merged commit. When it passes, `deploy.yml` starts by itself; nothing else starts it.
2. `deploy.yml` builds that commit's image and runs `infra/release.sh`. Cloud Run gives the new revision traffic only after it answers `/health`, and the script confirms that the revision has all traffic. It then does the same for `sifter-connect` and `sifter-mcp`, when those services exist.
3. When a step fails, the script gives traffic back to the earlier revision and the Deploy run fails.

After a merge, follow the Deploy run to its end. A commit whose CI run was cancelled by a later merge isn't deployed by itself; the later one holds it. The same goes for the daily rules update, whose merge starts no CI. If the Deploy run failed, the earlier version still serves: find the cause and fix it in a pull request. If a deployed version works badly, revert its pull request. The check covers the service's start, its settings file and `/health`, not Gmail, the AI or the Sheet.

## Domain Glossary

- **Command**: an email to the `+sift` / `+sifter` address describing a rule.
- **Rule**: a provider-neutral record of criteria and actions; Gmail filters are compiled output of rules.
- **Group**: a named rule (for example Auto-archive) holding many senders, split across several filters under Gmail's size limit.
- **Real sender**: the sender found from X-Original-From, X-Original-Sender, Sender or Reply-To when From is the owner's or a group's address. The List-ID is a separate, preferred match basis, never the group's own.
- **Sifter-enforced rule**: a rule Gmail filters can't express, applied by Sifter itself as mail arrives.
