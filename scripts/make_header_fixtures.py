"""Create anonymized, header-only test fixtures from newsletter .eml files.

Usage: python3 -I make_header_fixtures.py <source_dir> <output_dir> <owner_domain> <owner_name> <group_local_part>

Keeps only the headers Sifter needs for sender identity and filter matching,
replaces the owner's addresses with example.com addresses, and strips the
per-subscriber tokens from unsubscribe links, return paths and message IDs.
Message bodies are never copied.
"""
import email
import email.policy
import json
import re
import sys
from email.header import decode_header, make_header
from pathlib import Path
from urllib.parse import urlsplit

KEEP = [
    "From", "Sender", "Reply-To", "Return-Path", "To", "Cc", "Delivered-To",
    "X-Original-To", "X-Original-Sender", "X-Original-From", "X-Forwarded-For",
    "X-Forwarded-To", "List-ID", "List-Unsubscribe", "List-Unsubscribe-Post",
    "List-Post", "List-Help", "List-Archive", "Precedence", "Auto-Submitted",
    "X-Auto-Response-Suppress", "Subject", "Date", "Message-ID", "MIME-Version",
    "X-Mailer",
]

OWNER_DOMAIN = ""
GROUP_LOCAL = ""
ADDR_RE = re.compile(r"([A-Za-z0-9._%+=&-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})")
URL_RE = re.compile(r"https?://[^\s<>,\"]+")
OWNER_NAMES: list = []


def owner_addr(local: str) -> str:
    base = local.split("+")[0].lower()
    if base == GROUP_LOCAL:
        return "group@example.com"
    return "user@example.com"


def scrub_addr(match: re.Match, header: str) -> str:
    local, domain = match.group(1), match.group(2)
    if domain.lower().endswith(OWNER_DOMAIN):
        return owner_addr(local)
    # Tokenized local parts (bounce/VERP/unsubscribe addresses) lose the token.
    if header == "Return-Path":
        return f"bounce@{domain}"
    if header in ("List-Unsubscribe", "Sender", "Reply-To") and (
        len(local) > 24 or re.search(r"[0-9a-f]{12,}|[+=&]", local, re.I)
    ):
        return f"{'reply' if header == 'Reply-To' else 'unsubscribe'}@{domain}"
    return f"{local}@{domain}"


def scrub_url(match: re.Match) -> str:
    parts = urlsplit(match.group(0))
    return f"{parts.scheme}://{parts.hostname}/unsubscribe"


def scrub(header: str, value: str) -> str:
    value = re.sub(r"\s+", " ", value).strip()
    if header == "List-Unsubscribe":
        value = URL_RE.sub(scrub_url, value)
        value = re.sub(r"mailto:([^@>]+)@([^>?]+)[^>]*", r"mailto:unsubscribe@\2", value)
    value = ADDR_RE.sub(lambda m: scrub_addr(m, header), value)
    value = re.sub(rf"\b{re.escape(GROUP_LOCAL)}\.{re.escape(OWNER_DOMAIN)}\b", "group.example.com", value, flags=re.I)
    value = re.sub(rf"\b{re.escape(OWNER_DOMAIN)}\b", "example.com", value, flags=re.I)
    for pattern, repl in OWNER_NAMES:
        value = pattern.sub(repl, value)
    return value


def decoded(value) -> str:
    try:
        return str(make_header(decode_header(str(value))))
    except Exception:
        return str(value)


def auth_summary(msg) -> str | None:
    text = " ".join(str(v) for v in (msg.get_all("Authentication-Results") or []))
    dkim = sorted(set(re.findall(r"header\.(?:d|i)=@?([A-Za-z0-9.-]+)", text)))
    spf = sorted(set(d.split("@")[-1] for d in re.findall(r"smtp\.mailfrom=([^\s;]+)", text)))
    parts = [f"dkim=pass header.d={d}" for d in dkim if OWNER_DOMAIN not in d]
    parts += [f"spf=pass smtp.mailfrom={d}" for d in spf if OWNER_DOMAIN not in d]
    return "; ".join(["mx.example.com"] + parts) if parts else None


def main(src: Path, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    index = []
    for n, path in enumerate(sorted(src.glob("*.eml")), start=1):
        msg = email.message_from_bytes(path.read_bytes(), policy=email.policy.compat32)
        lines = []
        for name in KEEP:
            for value in msg.get_all(name) or []:
                if name == "Message-ID":
                    m = ADDR_RE.search(scrub("From", str(msg.get("From", ""))))
                    domain = m.group(2) if m else "example.com"
                    value = f"<fixture-{n:03d}@{domain}>"
                elif name == "X-Mailer":
                    value = re.sub(r"\*\*CID[^*]*\*\*", "", str(value)).strip()
                else:
                    value = scrub(name, decoded(value) if name in ("Subject", "List-Unsubscribe") else str(value))
                lines.append(f"{name}: {value}")
        auth = auth_summary(msg)
        if auth:
            lines.append(f"Authentication-Results: {auth}")
        name = re.sub(r"[^A-Za-z0-9 ._()-]", "", path.stem) + ".headers.eml"
        (out / name).write_text("\r\n".join(lines) + "\r\n\r\n", encoding="utf-8")
        index.append({"file": name, "publication": path.stem.split("(")[0].strip(),
                      "hasListId": bool(msg.get("List-ID"))})
    (out / "index.json").write_text(json.dumps(index, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {len(index)} fixtures to {out}")


if __name__ == "__main__":
    if len(sys.argv) != 6:
        sys.exit(__doc__)
    OWNER_DOMAIN = sys.argv[3].lower()
    GROUP_LOCAL = sys.argv[5].lower()
    name_pattern = r"\s+".join(map(re.escape, sys.argv[4].split()))
    OWNER_NAMES = [(re.compile(name_pattern, re.I), "Test User"),
                   (re.compile(rf"\b{re.escape(GROUP_LOCAL)}\b(?![@.])", re.I), "Test Group")]
    main(Path(sys.argv[1]), Path(sys.argv[2]))
