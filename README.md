# Sifter

Manage Gmail filters with plain-English email commands.

[![Sifter at a glance: manage Gmail filters by emailing plain-English commands to your own +sift address, with a preview, undo and safety checks.](docs/sifter-infographic.svg)](docs/sifter-infographic.svg)

*Sifter on one page. A [PNG copy](docs/sifter-infographic.png) is there for slides and email.*

Reply to any message, address the reply to your own `+sift` (or `+sifter`) address, and say what you want: "archive anything like this", "label these Receipts and skip the inbox". Sifter works out what to match, shows you a preview, and creates the Gmail filter. It works from the Gmail app on any device, with nothing to install.

> **Status:** phase 1's filter commands are built and covered by automated tests. Live checks on a real mailbox are still open, and Sifter isn't ready for general use yet.

## Why

- Gmail's filter screen is buried in settings and hard to use on a phone.
- Filters pile up, overlap and contradict each other.
- Many newsletters arrive through groups or forwarding and look like they come from you, which makes them hard to filter on the From line. Sifter uses the real sender (List-ID, Sender, Return-Path and related headers) instead.

## How it works

1. **Send a command.** Reply to a message, or write a new email, to `you+sift@yourdomain.com`.
2. **Sifter interprets it.** An AI model turns your words into a structured rule. Ordinary, tested code (not the AI) builds the Gmail filter.
3. **Preview, then apply.** Sifter replies in the same thread with what will match and a few example subjects. Reply "yes" to apply it, or include "confirm" in the original command to skip the preview.
4. **Stay tidy.** Command emails never sit unread in your inbox and are moved to Trash once handled. Every change is logged.

Examples:

| Command | What happens |
| --- | --- |
| "Archive anything like this." (as a reply) | Matches the newsletter's List-ID and skips the inbox |
| "Add this sender to auto-archive." | Adds the sender to a grouped rule that Sifter splits across filters as needed |
| "List my rules for Acme." | Replies with the matching rules |
| "Undo." (on Sifter's reply) | Removes the rule and its filters |

## Phase 1 scope

- Email commands at `+sift` and `+sifter`, with preview and confirm.
- Rules and groups (such as Auto-archive), compiled into Gmail filters that stay under Gmail's size limit.
- Real-sender matching, including newsletters that appear to come from your own address.
- Importing and consolidating existing filters, only after you approve the plan.
- Several Google Workspace accounts from one deployment.
- Optional Pushover notifications: sign-in codes from new mail, and alerts for mail a rule picks.
- Safety: only commands you sent are accepted, message content is never treated as instructions, permanent deletion is impossible, and a rule forwards mail only to an address you wrote yourself, after a preview and once that address has confirmed to Gmail.

Later phases: newsletter digests and a reader, Outlook (Microsoft Graph), and a browser extension. See [docs/phase-1-plan.md](docs/phase-1-plan.md) for the full plan.

## Architecture

- **Language:** TypeScript.
- **Hosting:** one Google Cloud Run service, using Gmail push notifications through Pub/Sub and a daily Cloud Scheduler job. Fits in the free tiers at personal volume.
- **Access:** Google Workspace domain-wide delegation, authorized once per domain by its admin. Signing in with Google, one person at a time, is being added.
- **AI:** Gemini through Vertex AI by default, with Claude on Vertex AI as an alternative.
- **Layout:** `core` (provider-neutral rules, query compiler, sender identity), `gmail` (a `MailProvider` implementation), `ai` (an `AiClient` interface), and `service` (Cloud Run entry points).

## Repository contents

- [`docs/phase-1-plan.md`](docs/phase-1-plan.md): the phase 1 plan and decisions.
- [`docs/hosting-setup.md`](docs/hosting-setup.md): setting up Google Cloud, deployment and Workspace authorization.
- [`packages/core`](packages/core): the provider-neutral rules engine (sender identity, rule schema, Gmail compilation).
- [`packages/service`](packages/service): the Cloud Run service.
- [`infra/Setup-GoogleCloud.ps1`](infra/Setup-GoogleCloud.ps1): creates the Google Cloud resources; safe to re-run.
- [`tests/fixtures/newsletter-headers/`](tests/fixtures/newsletter-headers/): anonymized, header-only newsletter fixtures for sender identity and matching tests.

## Development

Requires Node.js 22 or later.

```sh
npm install
npm run typecheck
npm test
```

Development uses the IntelliSDLC.ai process tools, installed on the development machine or Codespace with their global install script. They aren't part of this repository.

## License

Sifter is available under the [MIT License](LICENSE). Files that come from other projects, such as the shared AI instructions and skills under `.github` and `.claude`, keep the terms of those projects.
