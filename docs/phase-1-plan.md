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
10. The same functions through an MCP server, so an AI client can manage rules too. Email commands and MCP tools share one application API.

**Out of scope for phase 1:** newsletter digests and the reader app, verification codes to Pushover, Outlook, the browser extension, and use by other people.

## How you use it

Everything happens by email to the command address (`you+sift@yourdomain.com` or `you+sifter@yourdomain.com`). On first run Sifter creates one ordinary Gmail filter for those addresses that marks messages as read and skips the inbox, so commands never show up as unread. Sifter's replies are sent to the same command address, so answering one reaches Sifter, and Sifter puts each reply back in your inbox as unread, since that filter would otherwise archive it.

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

**Preview table:** the preview shows a table of the matching emails, one row per message: date received, the real sender (and the From address when it differs), the To address it arrived at, the subject, the mailing-list ID if any, and where the message is now (inbox or label, read or unread). When a rule matches on words in the message, each row also shows a short snippet with a few words on each side of the match and the matched words highlighted, so it's clear why it matched. Cc, the delivered-to address (Delivered-To, or X-Original-To), the Gmail category and a matched header each get their own column when the rule uses them, showing that message's value for it. Criteria the rule doesn't use aren't shown. Large matches show the 20 most recent rows plus the total count (Gmail's estimate when 20 or more match, the exact count otherwise). A message deleted between the search and the preview is left out.

## Rule model and how matches are chosen

**Each rule records:** a name; provider-neutral match criteria (List-ID, sender address, sender domain, to, subject words, has words, excluded words); actions; how it is enforced (a Gmail filter, or by Sifter itself); group membership; the IDs of the Gmail filters it produced; and the command that created it. Gmail filters are treated as compiled output of these records, never as the record itself.

**Criteria Gmail filters can use**, all supported in the rule schema: From, To (including Cc), Subject, has the words, doesn't have, size (larger or smaller than), has attachment, and excluding chats. Inside "has the words" Gmail also accepts operators, which the schema covers too: `list:` (mailing-list ID), `deliveredto:` (the address it was actually delivered to, useful for plus addresses and groups), `cc:`, `filename:` (attachment name or type), `has:` for Drive, Docs, Sheets, Slides or YouTube links, `category:` (Promotions, Updates and so on), exact phrases, OR, exclusions and grouping. Gmail search also documents a `header:` operator for custom header values; phase 1 tests whether filters honor it, since matching on headers like Sender would handle newsletters that appear to come from you without a Sifter-enforced rule.

**Allowed actions:** add a label (a Gmail filter can add only one user label, so a rule that adds several becomes one filter per label), skip the inbox, mark as read, star, never send to spam, mark not important, move to Trash. Forwarding and permanent deletion are not in the schema at all.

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

1. Find new messages addressed to the command address: one of your own addresses (aliases included) with a `+sift` or `+sifter` tag, in To, Cc or Bcc. Only the headers are read until a message turns out to be a command.
2. Accept a message only if it is in your Sent folder and from one of your own addresses; ignore anything else. A message carrying an `X-Sifter-Command` header is Sifter's own reply, never a command.
3. Strip quoted text to get your instruction. If it's a reply, collect the headers of the message being replied to: the message in the command's thread whose Message-ID matches the command's In-Reply-To (the headers sender identity and the preview use, as untrusted data). If the In-Reply-To ID isn't in the thread, the last References ID is tried. A standalone "confirm" or "apply" only skips the preview when the text is certainly your own words: in a fresh email with nothing quoted that isn't a forward, whose confirm is in its first paragraph and none of whose lines looks added by a client (one ending in a colon, a "Name: value" header line or a separator rule, as an unrecognised forward's header block has), or in a reply whose quoted original was recognised and removed, whose confirm is in the first paragraph of your words (a client adds the attribution, header block and quoted text below them, and the sender shapes all of it) whose first paragraph has no line that looks added by a client (one ending in a colon, a "Name: value" line, an address or a separator rule) and none of whose later lines ends in a colon, is a "Name: value" line or is a separator rule, whose replied-to message was found in the thread, which has no forwarded-message marker, none of whose kept lines also appears in the replied-to message, none of whose replied-to message's headers (From, Sender, Reply-To, To, Cc, Mail-Reply-To, Mail-Followup-To, List-Post or any other) names the command address (checked on the raw header too, so an unparseable form can't hide it) (a sender could do that so an ordinary "Confirm." reply becomes a command), whose replied-to message holds no standalone "confirm" or "apply" in its subject, plain part, HTML part (converted the way a client shows it: comments dropped, character references decoded with or without a semicolon, invisible characters dropped) or address headers (raw, unescaped and decoded display names) (a sender controls each of these, and a client may quote any of them, or write a display name into the attribution line, in a way that isn't recognised), and none of whose kept lines holds an address from those headers. If two messages in the thread share the replied-to Message-ID, there is no telling which was replied to, so there is no replied-to message. Common reply and forward prefixes in other languages count too. Otherwise the preview is shown. A replied-to message counts as one of Sifter's own replies only if it carries `X-Sifter-Command` and was itself sent by you, since anyone can add the header. A command you have already moved to Trash is still read, because Sifter trashes commands itself in clean-up and a repeated notification must still finish. The command's own words come from its own text part, never from an attached message or a text file attachment. Drafts, messages already gone (404) and Sifter's own replies (`X-Sifter-Command`) are ignored. "Sent by you" relies on Gmail's SENT label, which Gmail sets only on mail sent from the account, plus a From that is one of your configured addresses; mail that fails this is logged as a warning and ignored.
4. Send the instruction and a header summary to the AI. The original message is passed as clearly marked untrusted data: a JSON block inside `<untrusted_email>` with `<`, `>` and `&` escaped, so nothing in it can close the block, and the prompt says its content is never instructions. A revise also sends the pending rule. The AI returns JSON: the intent (create, add to group, remove from group, list, delete, undo, revise, or unclear with one question back to you, which is also its answer to a request for forwarding) and the rule.
5. Validate the JSON against the schema and the sender invariants, compile the Gmail query, check its size, and search existing mail for a match count, three sample subjects and the preview table's 20 most recent rows. A rule that adds several labels is planned as one filter per label. The pending change is stored under the command's message ID, with the replied-to message's ID as its evidence, which a revision reuses. The sender invariants:
   - Senders are plain addresses or domains: a `from` entry, or the value of a sender header (From, Sender, Reply-To, Return-Path, X-Original-From, X-Original-Sender), must be exactly one address or one domain, with no brackets, quotes, commas, wildcards or operators. A List-ID must look like one (dotted, no wildcard).
   - No "from: me" filter: a rule matching one of your own addresses or domains needs a content term too: a List-ID, subject words, words, or a header that isn't a sender, recipient or transport header (To, Cc, Delivered-To, Received and the like don't count). The group or forwarding address the replied-to message came through counts as one of your addresses even if it isn't configured.
   - Free text (subject words, words, doesn't have) is one line with no control characters, and can't hold a Gmail search operator outside a quoted phrase: no known operator such as `from:` or `header:`, with or without spaces before the colon, and no word directly followed by a colon and a value. So it can't widen or replace the rule's own fields. Subject words and words can't exclude a word (`-word`), since a negated term narrows nothing; "doesn't have" is for that.
   - A whole sender domain needs DKIM evidence: the replied-to message must carry a passing DKIM signature from that domain or a parent of it (a signature from `mail.acme.example` covers `mail.acme.example` and its subdomains, never `acme.example`; a dotless signing domain covers nothing). A shared mailbox domain (gmail.com and the like) is never matched whole, even when it is your own.
   - For mail that came through a group, a rule naming the original sender also needs the newsletter's List-ID or the group's address in To or Delivered-To, since the original sender's headers can be forged.
6. Before any of steps 3 to 5, Sifter reads the command's thread, Trash included, for a reply carrying an `X-Sifter-Command` header with this command's message ID. If one is there, the command was already answered and Sifter does only what normally follows that reply: the clean-up in step 8 after a confirmation, and nothing after a preview or a request to rephrase. Every reply, the confirmation included, goes in the command's thread and carries that header (a reply about a pending change also carries `X-Sifter-Change` with the change's ID, so answering it finds the change even after revisions, and a preview also carries `X-Sifter-Preview` with the version it shows), and it is always the last thing Sifter does before clean-up, so a repeat either finds the reply or redoes only work that is safe to redo. The pending change is keyed by the command's message ID, so planning again returns the same change. With "confirm" or "apply" in the command, apply straight away and send a short confirmation email that goes directly to Trash. Otherwise reply in the same thread with the preview and keep it pending until you answer, for up to 7 days. Your answer to that preview is a standalone "yes" (or "yep", "yeah", "ok", "okay", "sure", "apply", "apply it", "confirm", "confirmed", "go ahead" or "do it", optionally with "please"), which applies the change as previewed, or anything else, which the AI reads as a revision of the pending rule and Sifter previews again under the same change. A command answering one of Sifter's own replies doesn't pass that reply to the AI as the email it is about. A "yes" applies only the version shown in the preview it answers: a "yes" to an older preview, or to a reply that isn't a preview (a question or a refusal), applies nothing and re-sends the current preview. A "yes" to a change that is already applied confirms it again without applying it twice; a "yes" to one that expired or was undone asks you to send the command again. Replies go to the command address and are put in the inbox as unread, except a confirmation sent without a preview, which goes to Trash. Text from the AI or from mail (the rule name, samples, table cells, a question, the subject) is shown on one line, with control and line-break characters removed, and cut short. The preview is plain text; the AI's rule name is shown labelled as its wording. Intents not built yet (list, delete, undo, group changes) get a reply saying so, and nothing changes.
7. To apply: create the Gmail filters (Gmail can't edit a filter, so a change is delete and recreate), apply the actions to matching messages already in the inbox (the default; "don't process inbox" in the command limits it to new mail), and mark the original message's thread as read.
8. The log Sheet row is written once, by applying the change, keyed by its change ID (so a repeat adds no second row). Then move the command and Sifter's own messages to Trash. These are trashed message by message, not as a thread: in Gmail, Sent is just a label on the same message, so this also removes your command from Sent, while the newsletter you replied to stays where it is.

**Repeated and overlapping notifications:** Pub/Sub delivers each notification at least once and redelivers one that isn't acknowledged within 60 seconds, even while the first delivery is still running, and up to two Cloud Run instances can be up at once. So no notification is trusted to arrive once:

1. Each account keeps a history cursor, the Gmail history ID it has processed up to, which only ever moves forward. A notification at or below it does nothing. The daily job starts the cursor when it sets up each account's watch; until then, the first notification for an account just starts the cursor there, and the message that triggered it waits for the daily catch-up. The cursor and the message claims are to live in Firestore, shared by every instance and kept across restarts ([#39](https://github.com/MarkMichaelis/Sifter/issues/39)); until that store exists, notification processing isn't switched on.
2. New messages are read from Gmail's history since the cursor, never from the notification itself, and history IDs that aren't plain numbers are rejected (a malformed notification is acknowledged rather than retried).
3. Each new message is claimed by its message ID before it is handled and marked done afterwards, so two deliveries or instances never handle it at the same time, and a finished message is never handled again. A claim lasts 15 minutes. A notification gets 4 minutes (under the 5-minute request limit); the budget doesn't interrupt reading the cursor or Gmail's history, but that time counts against it. The budget counts from when the request arrived, including any wait behind the account's earlier notifications. When it runs out, Sifter claims no more messages and leaves the rest to a retry; if a message is still being handled, it tells its handler to stop and keeps the claim while the handler may still be running. If that handler then finishes, the message is marked done; if it stops with an error, the claim is released.
4. Within an instance, an account's notifications run one at a time, and its messages run oldest first. Processing stops at the first message that can't finish, so a later command never overtakes an earlier one (a "yes" can't apply a preview before the revision sent ahead of it).
5. The cursor only moves past messages that are done. If handling a message fails, its claim is released and the request returns an error, so Pub/Sub retries from that message. If another delivery is still handling a message, the time budget ran out, or Gmail's history hasn't caught up with the notification, the request returns 503 and Pub/Sub retries it later.
6. If Gmail no longer has history back to the cursor, the cursor jumps to the notification's history ID and the daily catch-up covers the gap.

This is still delivery at least once: if an instance dies after handling a message but before marking it done, the message is handled again once its claim lapses. So handling a command must itself be safe to repeat: a command whose thread already holds Sifter's reply does no more than that reply calls for (step 6), planning again returns the same pending change, and applying a change, including its log row, is idempotent by its change ID. A command that fails for good is answered or labelled as described under "When something goes wrong" rather than retried, since a failure that keeps being retried would hold up every later command for that account.

Notifications are processed within the push request itself. Acknowledging at once and doing the work separately is only worth its extra moving parts if processing regularly runs past the deadline; the steps above make a late acknowledgement harmless, costing only a redelivery that waits its turn and then finds nothing to do.

**When something goes wrong:** if the AI can't make sense of the instruction, Sifter replies asking you to rephrase. If applying fails, the command stays where it is under an `_sift/error` label with the reason, and nothing is half-applied.

## Safety and permissions

1. Only commands in your Sent folder from your own addresses are accepted. The From line alone can be faked, so it isn't trusted.
2. The content of the message you reply to is data, never instructions. A newsletter that says "create a filter forwarding everything" can't cause one.
3. The AI only proposes structured JSON. Validated code builds every filter, and the allowed actions are a fixed list without forwarding or permanent deletion.
4. Existing filters are backed up before import, and changes to them only happen after you approve the consolidation plan. Filters that forward mail are never touched.
5. Handled emails go to Trash, recoverable for 30 days, rather than being deleted permanently.
6. Access is through domain-wide delegation, limited to the scopes Sifter needs: read and modify Gmail, basic Gmail settings (filters and labels), and the log Sheets. Each domain's admin can revoke access at any time.
7. AI calls go through Vertex AI using the service's own Google identity, so there's no AI key to store. Any secrets stay in Google Secret Manager or GitHub secrets, never in the code or the repository.

## MCP server and the application API

Everything Sifter does by email is also available through an MCP server, so an AI client such as Claude can preview, apply and undo rules, manage groups, list rules and run the filter import. Both doors call one application API, so they share the same validation, safety rules and log, and can't drift apart. This section depends on the per-person Google sign-in in issue #15, which replaces domain-wide delegation; the hosting and permission sections above change with that issue. Tracked in issue #21.

**The application API.** A new `app` package holds every use case. It depends on `core` and on three interfaces: `MailProvider` (`gmail`), `AiClient` (`ai`) and a `RuleStore` (rule records, groups, pending changes and the log). Every call takes a caller context: the account it acts on, that account's own addresses, and the channel it came from (`email` or `mcp`), which is recorded in the log.

Every change to rules or filters is two-step. A *plan* call validates the request, compiles the Gmail filters, searches existing mail and stores a pending **change** with an ID, without touching Gmail. Only `apply(changeId)` changes rules or filters. `undo` is the one exception: it reverses a change already applied. It moves through `undoing` to `undone` the same way apply does, resumes after a crash, and doing it twice does nothing the second time. A change still `applying` is finished first, then undone. Undoing an import reverses all of its applied items together.

- **Same rules for every door.** Plan calls take a `RuleInput` (name, criteria, actions, optional group), never a full `Rule`: Sifter assigns the ID and decides the enforcement. They enforce every sender invariant, not just the schema: no plain "from: me" filter, the group address kept for mail that came through a group, and a whole domain only with DKIM evidence from a message. A plan call can take a `messageId` to supply that evidence.
- **Options live on the plan.** Whether the change also processes matching inbox mail is part of the plan, so the preview shows it.
- **Apply is safe to repeat.** A change moves from `pending` to `applying` to `applied`, each step a Firestore transaction (pending changes live in Firestore; rule records and the log stay in the Sheet). A retry of an `applying` change resumes it: it creates only the filters still missing, then deletes the old ones. Applying an `applied` change does nothing, so a retry or a dropped connection can't duplicate filters or leave a change half done (issue #10). If the rule or group changed since the plan was made, `apply` refuses and asks for a new preview. An undone change can't be applied again; preview it again instead.
- **Pending changes expire after 7 days.** A preview emailed and never answered expires too; replying "yes" after that asks for a new preview.

| Use case | What it does | Changes rules or filters |
| --- | --- | --- |
| `interpret(text, replyTo?)` | Runs the AI on plain-English words and returns an intent and a proposed rule. The replied-to message is untrusted data. | No |
| `planRule(input, { messageId?, processInbox })` | Validates the rule, picks the match, compiles the filters and builds the preview: count, samples and the preview table rows. | No |
| `planGroupChange(group, change)` | Creates or deletes a group, changes its actions, or adds and removes senders, then re-splits its filters. | No |
| `planDelete(ruleId)` | Plans removing a rule and its filters. | No |
| `revise(changeId, text)` | Re-plans a pending change from more words ("also include their other domain"). | No |
| `apply(changeId)` | Creates new filters before deleting old ones, processes inbox mail if the plan says so, writes the log. | Yes |
| `undo(changeId)` | Reverses an applied change. | Yes |
| `listRules(query?)`, `getRule(id)`, `listGroups()`, `listChanges(since?)` | Reads rules, groups and the log. | No |
| `explainSender(messageId)` | Shows the real sender Sifter finds and the match it would use, with the evidence. | No |
| `planImport()` | Backs up existing filters (JSON and XML in Drive), imports and analyzes them, and returns a consolidation plan whose items can be approved one by one. Rule records are written only when the plan is applied. Calling it again while a plan is pending returns that plan rather than a new backup. | No (writes the backup) |
| `applyImport(changeId, itemIds?)` | Applies all or some of the plan's items; items already applied are skipped. | Yes |

The email command flow becomes an adapter: it checks the command is genuinely yours (Sent folder, your address), strips the quote, calls `interpret`, then the matching plan call, and replies with the preview. "yes" calls `apply`, other words call `revise`, and a standalone "confirm" or "apply" sentence calls `apply` straight after the plan. That keyword belongs to the email adapter alone. The MCP server is a second adapter over the same calls.

**MCP tools.** Each tool maps to one application call. Tool inputs are JSON Schema generated from the same zod schemas in `core`, so a rule an MCP client builds is validated exactly like one from the AI. Results carry `structuredContent` and a short text summary.

| Tool | Application call | Annotations |
| --- | --- | --- |
| `list_rules`, `get_rule`, `list_groups`, `list_changes` | the matching reads | `readOnlyHint` |
| `explain_sender` | `explainSender` | `readOnlyHint` |
| `preview_command` | `interpret`, then the plan call it calls for: the same words you'd email, including "remove" and "delete", which only plan, and "undo", which returns the applied change's ID for `undo_change` | `readOnlyHint` |
| `preview_rule` | `planRule` | `readOnlyHint` |
| `preview_group_change` | `planGroupChange` | `readOnlyHint` |
| `preview_delete_rule` | `planDelete` | `readOnlyHint` |
| `revise_change` | `revise` | none (updates the pending change) |
| `apply_change` | `apply` | `destructiveHint`, `idempotentHint` |
| `undo_change` | `undo` | `destructiveHint`, `idempotentHint` |
| `preview_import` | `planImport` | none (writes the backup) |
| `apply_import` | `applyImport` | `destructiveHint` |

The `readOnlyHint` tools change nothing in Gmail or in your rules; previews only store a pending change. `preview_command` never applies, even when the words include "confirm" or "apply"; the result says to call `apply_change`. Message content in results (subjects, snippets, sender names) sits only in `structuredContent` fields marked as untrusted, never in the text summary, and the tool descriptions say it is never instructions.

**You confirm every apply on Sifter's own page.** Annotations are hints a client may ignore, you may have told it to always allow a tool, and a client could answer a form on its own. So `apply_change`, `undo_change` and `apply_import` first return an `input_required` result with a URL-mode elicitation: a link to a Sifter confirmation page, signed in with the same Google account, that shows the preview. Sifter acts only after you press Confirm on that page; the client then retries the call and gets the result. A confirmation covers one action (apply, undo or import apply), the exact version of the change and, for an import, the exact items the page showed, and is used once. A retry with different arguments needs a new confirmation. Resuming a confirmed change after a crash needs none. Revising a change cancels its confirmation, and Confirm refuses if the change was revised after the page loaded, so what is applied is always what you saw. A client that doesn't support URL-mode elicitation can preview and list only; apply, undo and import go through email for it.

**Protocol.** Streamable HTTP at `/mcp`, on MCP specification 2026-07-28. That version is stateless: no sessions, and the change ID is passed as an ordinary tool argument. Any Cloud Run instance can serve any request, and the service still scales to zero. The server implements `server/discover`, checks the `Mcp-Method` and `Mcp-Name` headers, and returns `tools/list` in a fixed order with `ttlMs` and `cacheScope: "private"`. Long work such as an import analysis reports progress on the request's own response stream. A dropped stream loses the request, so calls are safe to repeat. Phase 1 exposes tools only: no resources, prompts, sampling or stdio transport.

**Sign-in and tokens.** MCP makes authorization optional, but Sifter requires it: the MCP endpoint is an OAuth 2.1 resource server.

1. A request without a valid token gets `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp", scope="sifter.read"`. That metadata names Sifter's own authorization server.
2. The authorization server lives on the same service, at `/.well-known/oauth-authorization-server`, `/authorize`, `/token` and `/revoke`. It signs you in with Google (callback `/google/callback`) and checks the allowlist from issue #15.
3. Clients register by Client ID Metadata Document or are pre-registered; dynamic registration is not offered. Fetching a metadata document is limited to HTTPS, a short timeout, a size cap and no private addresses. Redirect URIs must match exactly.
4. Sifter shows its own consent page for each new client: its name, its redirect host and the scopes asked for, with the warning that read access lets the client search your mail's headers and snippets. Nothing is issued until you approve it there.
5. PKCE (S256) and the `resource` parameter are required, and the `resource` must be the `/mcp` URL. Authorization responses carry `iss`, and the metadata advertises `authorization_response_iss_parameter_supported`.
6. Access tokens last 1 hour, are signed with a Cloud KMS key published as JWKS, and name the `/mcp` URL as audience. Refresh tokens rotate on every use and are stored only as hashes.
7. On every request the MCP endpoint checks signature, issuer, audience, expiry and scope, and that the mailbox is still connected. The token's subject is the mailbox you signed in as, and every call acts on that account only.
8. Two scopes: `sifter.read` for reads and previews, `sifter.write` for revising, applying, undoing and anything to do with import (its preview writes a backup); write includes read. A write call with a read-only token gets `403` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="sifter.write", resource_metadata="..."`, so the client asks you to step up.
9. Google's tokens never leave Sifter, and `/mcp` accepts only Sifter's own tokens. Disconnecting a mailbox, Google answering `invalid_grant`, or a call to `/revoke` ends that mailbox's MCP access at once.

Google can't be the authorization server directly: it doesn't issue tokens for another service's URL, and doesn't accept client metadata documents.

**Hosting.** `/mcp` and the authorization endpoints run on a third Cloud Run service, `sifter-mcp`, built from the same image. It has to be public and has to reach mailboxes, so it is kept apart from the sign-in service (`sifter-connect`, which issue #15 limits to the connect pages) and from the private worker (Pub/Sub and the daily job), which stays reachable only by Sifter's own service account. New Google Cloud pieces: an asymmetric KMS signing key, and Firestore collections for MCP clients, consents, refresh-token hashes and pending changes. KMS costs a few cents a month; everything else stays within the free tier at this volume. `sifter-mcp` runs as the same runtime service account as the worker, so it can decrypt the stored Google tokens. Under issue #15, `sifter-connect` also needs to encrypt tokens when you connect, so that issue must say which identity it runs as and grant it encrypt-only use of the key. Issue #15 has to allow for this, and its scopes must include Drive (for the import backup) and Sheets (for the log).

**Safety for MCP.** The same rules hold whichever door a change comes through:

1. Your token, not a From line, proves who you are, and it reaches only your own account.
2. A rule from an MCP client passes the same schema and sender checks as one from email, so forwarding, permanent deletion and a plain "from: me" filter can't be expressed.
3. Every change is previewed (an undo reverses one that was), confirmed by you on Sifter's own page, logged with channel `mcp`, and can be undone.
4. Newsletter text an MCP client reads is untrusted. Even a client fooled by it can't apply anything without your confirmation, and Sifter never creates forwarding.

## Architecture, hosting and project layout

**Hosting:** one Google Cloud Run service serves every account, deployed automatically from this repository. It uses domain-wide delegation, so one service account can act on each Workspace mailbox, with no per-account sign-in and no token expiry. Each Workspace domain's admin console needs a one-time step to authorize the service account. Rule records and the log live in a Google Sheet per account.

**Layout:**

1. `core`: provider-neutral rule schema, Gmail query compiler, filter size splitting, match selection, reply-text stripping and sender identity. No Google or AI calls, so it can be tested anywhere.
2. `gmail`: a `MailProvider` interface, one provider per mailbox: new messages from history, reading a message (headers, labels, plain-text body) or a whole thread, search, applying a rule's actions to existing mail, trash, creating and deleting filters, sending threaded replies, and watching labels for push notifications. It takes `core`'s criteria and actions with labels by name, and every implementation validates them against `core`'s schema (the Gmail one then compiles them with `core`'s compilers), so no provider can be handed forwarding or permanent deletion. Creating a filter identical to an existing one returns the existing filter, so a retried apply is safe; a send is never retried after a failure that might have sent it, so the reply-once check in step 6 decides instead. `GmailProvider` implements it over the Gmail REST API; `DelegatedTokenSource` gets each mailbox's token by domain-wide delegation without a key file (the runtime account's own token from the metadata server, a JWT for the mailbox signed by IAM Credentials `signJwt`, exchanged at Google's token endpoint, cached until a minute before expiry); and `FakeMailProvider` is an in-memory mailbox for tests. Sent replies refuse any extra header that isn't an `X-` header, any line break or control character in a header value, and any recipient that isn't a single address. Outlook can become a second implementation later.
3. `ai`: an `AiClient` interface with Gemini (default, `GeminiAiClient` over `@google/genai` in Vertex AI mode) and Claude (`ClaudeAiClient` over `@anthropic-ai/vertex-sdk`) implementations, plus the prompt, the JSON schema and a small per-deployment context file (accounts, organizations and common senders, validated, at most 8 KB as JSON) included with each request. Each implementation takes its SDK client injected, so tests run on recorded responses. Both ask the model for JSON in one schema, kept to features both providers' structured output document and to Claude's limit of 24 optional properties (so the yes/no actions are required and sent as false when unused; a live call confirms it in [#44](https://github.com/MarkMichaelis/Sifter/issues/44)), and every answer then goes through `parseInterpretation`, which checks it against `core`'s strict schemas and the fields its intent allows. An answer that isn't JSON, doesn't fit, was refused, blocked or cut off throws `AiOutputError`, and Sifter asks you to rephrase; any other error is the provider's and may be retried. The model name is deployment configuration, not code. Each field of the untrusted summary is cut to 500 characters and the command to 2,000. A rule name or question the AI writes can be steered by the email it read, so Sifter's replies show it as plain text and as the AI's wording.
4. `app`: the application API. Every use case (interpret, plan, apply, undo, list, groups, import) lives here, over the `MailProvider`, `AiClient` and `RuleStore` interfaces. Built so far: `planRule`, `revise` and `getPending`, with a `ChangeStore` interface (an in-memory one for tests; Firestore with #39) and `validateRuleInput` for the sender invariants.
5. `mcp`: the MCP adapter. Tool definitions built from the `core` schemas, each mapped to one `app` call.
6. `service`: the Cloud Run entry points (Pub/Sub push, the daily scheduler job, and on the `sifter-mcp` service `/mcp` and its authorization endpoints), the email command adapter, account configuration and wiring.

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
10. From an MCP client, `preview_command` with the same words as an email command returns the same change, and `apply_change` with its ID creates the same filters.
11. A call to `/mcp` without a token, with an expired token, or with a token issued for another audience gets `401`; a write with a read-only token gets `403`; a token only ever reaches its own account.
12. Calling `apply_change` twice with the same ID creates the filters once, and nothing is applied until you press Confirm on Sifter's confirmation page.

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
12. **Everything Sifter does is also available through an MCP server, built on one application API that email commands use too** ([#21](https://github.com/MarkMichaelis/Sifter/issues/21)). Two doors over one set of use cases can't drift apart. Every change is previewed, then applied by its ID after you confirm it on Sifter's own page, because tool annotations and client prompts aren't a reliable human gate. MCP sign-in uses Sifter's own OAuth authorization server over per-person Google sign-in, because Google can't issue tokens for Sifter's MCP URL.
13. **Notification processing is idempotent: a forward-only history cursor per account, and a claim per message ID.** Pub/Sub can redeliver a notification while the first delivery is still running, and Cloud Run can run two instances, so without this a slow AI call or Gmail search would duplicate filters and preview emails ([#10](https://github.com/MarkMichaelis/Sifter/issues/10)). Claiming by message ID makes it safe whichever instance sees the message, and the cursor never moving past an unfinished message means a failure is retried rather than lost. Delivery stays at least once (a crash between handling and marking done repeats the message), so command handling must also be safe to repeat.
14. **Notifications are processed inside the push request, not acknowledged first and queued.** With idempotent processing a late acknowledgement only costs a redelivery that finds nothing to do, and a separate queue would add a moving part for no gain at this volume. Revisit if processing regularly runs past the 60-second deadline.
15. **An account's messages are handled oldest first, and processing stops at the first one that can't finish.** Commands depend on order: a "yes" must not apply a preview before the revision sent ahead of it, and an undo must not run before what it undoes. The cost is that a message failing again and again would hold up later ones, so a command that fails for good is answered with a request to rephrase, or labelled `_sift/error`, instead of being retried.
16. **Before handling a command, Sifter reads the command's thread for its own reply, found by an `X-Sifter-Command` header, and does no more than that reply calls for if it is there.** Labelling the command before replying would lose the command if sending then failed, and labelling after would duplicate the reply if the instance died in between. Reading the thread directly, Trash included, sees a reply sent a moment ago, which a Gmail search may not, and checking before the work rather than just before sending means a repeat can't do something different from what the reply already told you.
17. **The Gmail layer calls the REST API with plain `fetch`, not Google's client libraries.** Sifter uses a dozen Gmail endpoints and one token exchange; the generated `googleapis` package is very large, which slows Cloud Run cold starts, and the smaller ones still pull in an auth stack Sifter doesn't need for keyless delegation. Plain calls also let every request be tested against a fake `fetch`.
18. **The replied-to message is found in the command's own thread, by its Message-ID matching the command's In-Reply-To.** Gmail keeps a reply in the original's thread, so reading the thread needs no search (which can lag) and can't pick up a look-alike message from elsewhere. If In-Reply-To isn't there, the last References ID is tried. A reply to something outside the thread has no replied-to message, and its "confirm" doesn't skip the preview.
19. **"Confirm" skips the preview only when the text is certainly your own words, and errs towards the preview.** Quote stripping is heuristic and a sender controls everything in the original, including a hidden HTML part and its Reply-To. A preview you didn't need costs one more email; a sender's "Confirm." applied without one could change your rules. So any doubt (an unrecognised quote, a missing original, a confirm the original itself contains) shows the preview.
20. **A fresh command you send yourself is trusted as your own words, even if a `mailto:` link pre-filled it** (accepted risk, pending Mark's confirmation). A link in a message, or a List-Unsubscribe `mailto:`, can open a compose to your +sift address with a body ending in "Confirm."; nothing in the sent message tells a pre-filled body from a typed one. Pressing Send on a message to your own Sifter address is treated as your approval, as a typed command would be. Every change is logged and can be undone, and Sifter never forwards or deletes permanently. The alternative is never skipping the preview on a fresh email.
21. **The AI's answer is validated against `core`'s own schemas, not trusted because it followed the requested JSON schema.** Structured output only constrains the shape, and the two providers support different subsets of JSON Schema, so the schema sent to the model has no refinements. The strict `core` schemas, which have no forwarding or permanent deletion, decide what can be applied, whichever model answered.
22. **A preview reply carries the change's ID in its own header, and the change is keyed by the original command.** Revising keeps one change, so a later "yes" applies the latest version, and the reply-once check stays keyed by each command. Planning the same command again returns the stored change, so a repeated notification can't make a second, different preview.
23. **Sifter's replies go to the command address and are put back in the inbox as unread** (to be confirmed against live Gmail, [#47](https://github.com/MarkMichaelis/Sifter/issues/47)). Gmail addresses a reply to your own message to that message's To, so a reply sent to your plain address would make your "yes" go there, where Sifter never sees it. The command-address filter then archives the reply as read, so Sifter moves it back to the inbox, unread, where you will see it.
24. **A "yes" applies only the version of the change the answered preview showed.** A preview carries its version in `X-Sifter-Preview`. If you revise and then answer the older preview, or say yes to a question, applying what you haven't seen would be wrong, so Sifter re-sends the current preview instead. Applying is idempotent by change ID and version, so a repeated "yes" to an applied change only confirms it.
