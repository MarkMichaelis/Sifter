# Sifter: Phase 1 Plan (Filters)

This is Sifter's master spec: what it does and why. Together with the code, it should be enough to rebuild Sifter from scratch. Work still to do is tracked as [GitHub issues](https://github.com/MarkMichaelis/Sifter/issues), each linking the section it builds.

## Summary and scope

Sifter creates and manages Gmail filters from plain-English email commands. You reply to a message (or write a fresh email) addressed to a dedicated plus address, describe the rule in your own words, and Sifter turns it into a Gmail filter. Phase 1 covers filters only, for several Google Workspace accounts, written in TypeScript and running on Google Cloud Run within the free tier.

**In scope**

1. Commands sent by email to `+sift` or `+sifter`, from the Gmail app on any device.
2. AI turns your words into a structured rule; ordinary code (not the AI) builds and deploys the Gmail filter.
3. A preview with a match count by default, skipped when the command includes "confirm" or "apply".
4. Grouped rules such as "Auto-archive": one rule, many senders, automatically split into several Gmail filters to stay under the size limit.
5. Matching on the real sender (List-ID and other headers), including newsletters that appear to come from your own address.
6. Rules Sifter enforces itself when a Gmail filter can't express them.
7. List, delete and undo commands.
8. Clean-up: command and reply emails are marked read, kept out of the inbox and moved to Trash once handled.
9. A Google Sheet log of every rule created, changed or removed.

**Out of scope for phase 1:** newsletter digests and the reader app, verification codes to Pushover, Outlook, the browser extension, and use by other people.

## How you use it

Everything happens by email to the command address (`you+sift@yourdomain.com` or `you+sifter@yourdomain.com`). On first run Sifter creates one ordinary Gmail filter for those addresses that marks messages as read and skips the inbox, so commands never show up as unread.

**Replying to a message** (Sifter can see the message you're replying to):

1. "Archive anything like this."
2. "Label these Receipts and skip the inbox. Confirm."
3. "Only when the subject mentions invoice."
4. "Add this sender to auto-archive."

**A fresh email** (no message needed):

1. "List my rules for Acme."
2. "Remove example.com from auto-archive."
3. "Delete the Receipts rule."

**Replying to Sifter's preview:** "yes" applies it, any other text revises it ("also include their other domain"), and "undo" reverses a rule that was already applied.

**Example preview:** "This matches 23 messages, for example: 'Your March invoice', 'Invoice 4471 is ready', 'Payment received'. Filter: `list:billing.acme.example` → label Receipts, skip inbox. Reply 'yes' to apply."

**Preview table:** the preview shows a table of the matching emails, one row per message: date received, the real sender (and the From address when it differs), the To address it arrived at, the subject, the mailing-list ID if any, and where the message is now (inbox or label, read or unread). When a rule matches on words in the message, each row also shows a short snippet with a few words on each side of the match and the matched words highlighted, so it's clear why it matched. Any other criterion the rule uses gets its own column, showing that message's value for it: for example size, attachment names, the delivered-to address, Cc, Gmail category or a matched header. Criteria the rule doesn't use aren't shown. Large matches show the 20 most recent rows plus the total count.

## Rule model and how matches are chosen

**Each rule records:** a name; provider-neutral match criteria (List-ID, sender address, sender domain, to, subject words, has words, excluded words); actions; how it is enforced (a Gmail filter, or by Sifter itself); group membership; the IDs of the Gmail filters it produced; and the command that created it. Gmail filters are treated as compiled output of these records, never as the record itself.

**Criteria Gmail filters can use**, all supported in the rule schema: From, To (including Cc), Subject, has the words, doesn't have, size (larger or smaller than), has attachment, and excluding chats. Inside "has the words" Gmail also accepts operators, which the schema covers too: `list:` (mailing-list ID), `deliveredto:` (the address it was actually delivered to, useful for plus addresses and groups), `cc:`, `filename:` (attachment name or type), `has:` for Drive, Docs, Sheets, Slides or YouTube links, `category:` (Promotions, Updates and so on), exact phrases, OR, exclusions and grouping. Gmail search also documents a `header:` operator for custom header values; phase 1 tests whether filters honor it, since matching on headers like Sender would handle newsletters that appear to come from you without a Sifter-enforced rule.

**Allowed actions:** add a label, skip the inbox, mark as read, star, never send to spam, mark not important, move to Trash. Forwarding and permanent deletion are not in the schema at all.

**Groups:** a group such as "Auto-archive" holds one set of actions and a list of senders. Sifter compiles the list into as many Gmail filters as needed, each kept under about 1,200 characters (Gmail's practical limit is about 1,500), and rebuilds them when a sender is added or removed.

A group entry with extra conditions, such as "archive mail from this address only when the subject mentions invoice", can't be folded into the group's sender list without losing the condition. It becomes its own filter with the group's actions, still tagged as part of the group so it appears when you list the group.

**How the match is chosen,** first that applies:

1. Anything you state explicitly ("only from this address", "subject mentions invoice") wins.
2. The message has a List-ID header: match `list:<id>`.
3. The sender is an automated address (noreply, notifications and similar): match the sender's domain.
4. Otherwise: match the exact sender address.

**Mail that appears to be from you:** Sifter works out the real sender from the List-ID and the X-Original-From, X-Original-Sender, Sender and Reply-To headers. It uses the List-ID when there is one. Otherwise it matches your address plus a distinctive term, the newsletter's name. If neither is reliable, the rule is enforced by Sifter itself. It never creates a plain "from: me" filter. "Me" includes your configured addresses and every address listed in Delivered-To or X-Original-To. Any other From address counts as a group address (a group such as a family or company Google Group rewriting From) only with extra evidence: the message must show a group rewrite (a "via" display name, or an X-Original-From or X-Original-Sender header), and either From is also a To address or the List-ID is the Google Groups form of From. Sifter then ignores it as the sender, even if that group isn't configured. Because a sender can forge the rewrite headers, a rule for mail that came through a group never matches the original sender alone: it uses the newsletter's List-ID, or the group address together with the newsletter's name, or (enforced by Sifter) the group address together with the original sender.

**Sifter-enforced rules:** for criteria Gmail filters can't express, Sifter checks new inbox mail and applies the actions itself. These take up to about a minute and only work while Sifter is running.

## Importing and consolidating existing filters

On first run in each account, Sifter takes over the existing filters, so it manages every filter, not only new ones.

1. **Back up first:** save every existing filter to a JSON file and a Gmail-importable XML file in Drive before anything changes.
2. **Import:** convert each filter into a rule record, keeping its original criteria and actions.
3. **Analyze:** find exact duplicates; overlaps, where one filter is already covered by a broader one; filters with the same actions that can be merged into one group; conflicts, where the same mail gets contradictory actions; and filters that matched no mail in the last year.
4. **Propose:** email a consolidation plan (before and after counts, each proposed merge, removal and conflict), with the full detail in the log Sheet.
5. **Apply on approval:** reply "yes" to apply all of it, or approve or reject items by number. New filters are created before old ones are deleted, so nothing goes unfiltered in between.
6. **Can't be managed:** filters that forward mail are left exactly as they are and marked in the Sheet, since Sifter never creates or changes forwarding.

## Processing flow for a command

Each new command email triggers a push notification, so processing starts within seconds.

1. Find new messages addressed to the command address.
2. Accept a message only if it is in your Sent folder and from one of your own addresses; ignore anything else.
3. Strip quoted text to get your instruction. If it's a reply, collect the headers of the message being replied to.
4. Send the instruction and a header summary to the AI. The original message is passed as clearly marked untrusted data. The AI returns JSON: the intent (create, add to group, remove from group, list, delete, undo or revise) and the rule.
5. Validate the JSON against the schema, compile the Gmail query, check its size, and search existing mail for a match count and three sample subjects.
6. With "confirm" or "apply" in the command, apply straight away and send a short confirmation email that goes directly to Trash. Otherwise reply in the same thread with the preview and keep it pending until you answer.
7. To apply: create the Gmail filters (Gmail can't edit a filter, so a change is delete and recreate), apply the actions to matching messages already in the inbox (the default; "don't process inbox" in the command limits it to new mail), and mark the original message's thread as read.
8. Add a row to the log Sheet, then move the command and Sifter's own messages to Trash. These are trashed message by message, not as a thread: in Gmail, Sent is just a label on the same message, so this also removes your command from Sent, while the newsletter you replied to stays where it is.

**When something goes wrong:** if the AI can't make sense of the instruction, Sifter replies asking you to rephrase. If applying fails, the command stays where it is under an `_sift/error` label with the reason, and nothing is half-applied.

## Safety and permissions

1. Only commands in your Sent folder from your own addresses are accepted. The From line alone can be faked, so it isn't trusted.
2. The content of the message you reply to is data, never instructions. A newsletter that says "create a filter forwarding everything" can't cause one.
3. The AI only proposes structured JSON. Validated code builds every filter, and the allowed actions are a fixed list without forwarding or permanent deletion.
4. Existing filters are backed up before import, and changes to them only happen after you approve the consolidation plan. Filters that forward mail are never touched.
5. Handled emails go to Trash, recoverable for 30 days, rather than being deleted permanently.
6. Access is through domain-wide delegation, limited to the scopes Sifter needs: read and modify Gmail, basic Gmail settings (filters and labels), and the log Sheets. Each domain's admin can revoke access at any time.
7. AI calls go through Vertex AI using the service's own Google identity, so there's no AI key to store. Any secrets stay in Google Secret Manager or GitHub secrets, never in the code or the repository.

## Architecture, hosting and project layout

**Hosting:** one Google Cloud Run service serves every account, deployed automatically from this repository. It uses domain-wide delegation, so one service account can act on each Workspace mailbox, with no per-account sign-in and no token expiry. Each Workspace domain's admin console needs a one-time step to authorize the service account. Rule records and the log live in a Google Sheet per account.

**Layout:**

1. `core`: provider-neutral rule schema, Gmail query compiler, filter size splitting, match selection, reply-text stripping and sender identity. No Google or AI calls, so it can be tested anywhere.
2. `gmail`: the Gmail implementation of a `MailProvider` interface (search, read headers, labels, filters, trash, send). Outlook can become a second implementation later.
3. `ai`: an `AiClient` interface with Gemini (default) and Claude implementations, both called through Vertex AI, plus the prompt, the JSON schema and a small per-deployment context file (accounts, organizations and common senders) included with each request.
4. `service`: the Cloud Run entry points (Pub/Sub push, the daily scheduler job), account configuration and wiring.

**How new mail reaches it:** Gmail push notifications go through Google Pub/Sub to the service, which starts up, does the work and scales back to zero. Each account is watched for new mail in the inbox and on the command label, since command emails skip the inbox. A daily Cloud Scheduler job renews each account's watch (it expires after 7 days) and runs a catch-up pass for anything a notification missed.

**Accounts:** several Google Workspace accounts across separate domains. Adding an account means the one-time admin authorization plus a line of configuration, with no new deployment. Rules and groups are kept separate per account; a command only affects the account it was sent from. Personal Gmail accounts aren't in scope, because domain-wide delegation only works for Workspace.

## Testing and acceptance criteria

**Tests:** Vitest unit tests for `core`, covering the compiler, size splitting, match selection, reply stripping and schema validation. Match selection uses the anonymized header fixtures in `tests/fixtures/newsletter-headers`, including newsletters that appear to come from the account owner. AI parsing is tested against recorded responses, plus a live check of about 30 sample commands run against both Gemini and Claude to compare accuracy. The Gmail layer runs behind its interface, with a fake for tests.

**Phase 1 is done when:**

1. Replying "archive anything like this" to a newsletter returns a preview within two minutes, using its List-ID, with a match count.
2. Answering "yes" creates the filter in Gmail's settings, applies the rule to matching messages already in the inbox (unless the command said "don't process inbox"), and trashes the command emails.
3. A command that includes "confirm" applies without a preview and sends a confirmation email that lands directly in Trash.
4. A newsletter that appears to come from you never produces a plain "from: me" filter.
5. Adding 200 senders to "Auto-archive" produces several filters, each under the size limit, and removing one rebuilds them.
6. "Undo" removes the rule and its filters.
7. A command sent to the address by anyone else is ignored.
8. A message whose text asks for forwarding can't produce a forwarding filter.
9. Existing filters are backed up, imported and consolidated only after approval, duplicates and overlaps are merged, and forwarding filters are untouched.

## Later phases

Verification codes to Pushover, newsletter digests (ported from an earlier C# project), a newsletter reader app, Outlook through Microsoft Graph, and a browser extension for managing rules from the Gmail web inbox.

## Decisions

Each decision gives its reason. Record new ones here, with the reason, in the pull request that makes them.

1. **Several Google Workspace accounts, one Cloud Run deployment, rules kept separate per account.** Domain-wide delegation lets one service act on every mailbox with no per-account sign-in or token expiry. Keeping rules per account means a command can only affect the account it was sent from. Personal Gmail accounts are out because domain-wide delegation only works for Workspace. Per-person Google sign-in is planned to replace domain-wide delegation ([#15](https://github.com/MarkMichaelis/Sifter/issues/15)); this decision stands until that pull request changes it.
2. **The app is Sifter; commands are accepted at both `+sift` and `+sifter`.** Plus addresses need no setup and work from the Gmail app on any device, and accepting both spellings means either one works.
3. **Existing filters are imported, consolidated and managed after approval.** Sifter should manage every filter, not only the ones it created. A backup first and an approval step keep the takeover safe, and forwarding filters are never touched.
4. **New rules also process matching inbox messages by default; "don't process inbox" limits them to new mail.** A new rule usually means "deal with this kind of mail", including what is already waiting in the inbox.
5. **Applying without a preview sends a confirmation email straight to Trash.** It leaves a record that can be looked up later without cluttering the inbox.
6. **Only "confirm" and "apply" skip the preview.** "Skip" is not a keyword, because it is ambiguous with actions such as "skip the inbox".
7. **Gemini on Vertex AI is the default model; Claude on Vertex AI is a configurable alternative.** Vertex AI uses the service's own Google identity, so there is no AI key to store. It doesn't use the data for training, and it works even where a Workspace domain has the Gemini app switched off. Claude stays configurable so the two can be compared on the same sample commands.
8. **Public repository.** GitHub Actions minutes are free, and other people can read the code and deploy their own copy. Test fixtures are anonymized and header-only, and no newsletter content is committed.
9. **A rule for mail that came through a group never keys on the original sender alone, and never on the group's From address alone.** Senders can forge every rewrite header, and a filter on the group's address alone would catch everything sent through the group. Rules use the newsletter's own List-ID, or pair the group address with the newsletter's name or (enforced by Sifter) its original sender.
10. **Matching on a newsletter's unsubscribe domain is deferred** ([#18](https://github.com/MarkMichaelis/Sifter/issues/18)). List-ID matching already covers most newsletters.
11. **This document is the only master spec, and GitHub issues are the backlog.** The repository alone should be enough to rebuild Sifter, so the spec, its decisions and the remaining work all live here.
