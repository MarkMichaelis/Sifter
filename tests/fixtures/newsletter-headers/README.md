# Newsletter header fixtures

Header-only test fixtures for Sifter's sender identity and filter matching (List-ID, Sender, Return-Path, List-Unsubscribe, "via group" forwarding, and newsletters that appear to come from the account owner).

They were generated from 46 real newsletter emails (19 publications) by `scripts/make_header_fixtures.py`:

- Message bodies are never copied; only the headers Sifter needs are kept.
- The owner's addresses are replaced with `user@example.com` and `group@example.com`.
- Per-subscriber tokens are removed from unsubscribe links, return paths, reply-to addresses and message IDs.
- Authentication results are reduced to the signing and sending domains.

`index.json` lists each fixture with its publication and whether it has a List-ID header.
