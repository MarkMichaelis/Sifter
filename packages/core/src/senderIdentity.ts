import {
  allHeaders,
  domainOf,
  firstHeader,
  parseAddress,
  parseAddressList,
  parseListId,
  type HeaderMap,
  type MailAddress,
} from "./headers.js";

/** The account owner's own addresses and domains, used to spot mail that only appears to come from them. */
export interface OwnerIdentity {
  /** Exact addresses the owner sends from or receives at, including group addresses. */
  addresses: readonly string[];
}

/** Where the identity of the real sender came from, for explaining a match. */
export type IdentitySource =
  | "from"
  | "x-original-from"
  | "x-original-sender"
  | "sender"
  | "reply-to";

export interface SenderIdentity {
  /** The real sender's address, when one could be determined. */
  address?: string;
  /** The real sender's domain. */
  domain?: string;
  /** Human-readable name of the real sender, with any "via group" wrapper removed. */
  displayName?: string;
  /** The newsletter's own List-ID, excluding lists that belong to the owner (such as their Google Group). */
  listId?: string;
  /** The owner's group or forwarding address the message came through, if any. */
  via?: MailAddress;
  /** True when the visible From address is one of the owner's own addresses. */
  appearsFromOwner: boolean;
  /** Which header supplied the real sender. */
  source?: IdentitySource;
  /** Domains that signed the message (DKIM), excluding the owner's domains. */
  signingDomains: string[];
  /** Domain of the bounce (Return-Path) address, excluding the owner's domains. */
  returnPathDomain?: string;
}

const VIA_PATTERN = /^['‘“"]?(.*?)['’”"]?\s+via\s+.+$/i;

/**
 * Works out who really sent a message from its headers.
 *
 * Newsletters forwarded through a Google Group, or sent on the owner's
 * behalf, show the owner's address in From. The real sender is then taken
 * from X-Original-From, X-Original-Sender, Sender or Reply-To, in that order,
 * skipping any value that is itself one of the owner's addresses.
 */
export function identifySender(headers: HeaderMap, owner: OwnerIdentity): SenderIdentity {
  const ownerAddresses = new Set(owner.addresses.map(canonicalAddress));
  const ownerDomains = new Set(owner.addresses.map(domainOf));
  const isOwner = (address: string | undefined) => !!address && ownerAddresses.has(canonicalAddress(address));
  const isOwnerDomain = (domain: string | undefined) =>
    !!domain && [...ownerDomains].some((d) => domain === d || domain.endsWith(`.${d}`));

  const from = parseAddress(firstHeader(headers, "From"));
  const viaName = from?.name ? VIA_PATTERN.exec(from.name)?.[1]?.trim() : undefined;
  const originalFrom = parseAddress(firstHeader(headers, "X-Original-From"));
  const originalSender = parseAddress(firstHeader(headers, "X-Original-Sender"));

  // A From address that is also where the message was delivered (a group or
  // forwarding address rewriting From) says nothing about the real sender,
  // even if it isn't configured. Delivered-To and X-Original-To are stamped by
  // the receiving server and are trusted. To is written by the sender, so it
  // only counts when the message also shows the signs of a group rewrite.
  const deliveredTo = ["Delivered-To", "X-Original-To"].flatMap((name) =>
    allHeaders(headers, name).flatMap((value) => parseAddressList(value).map((a) => a.address)),
  );
  const to = allHeaders(headers, "To").flatMap((value) => parseAddressList(value).map((a) => a.address));
  const looksRewritten = viaName !== undefined || originalFrom !== undefined || originalSender !== undefined;
  for (const address of deliveredTo) ownerAddresses.add(canonicalAddress(address));
  if (looksRewritten && from) {
    // The rewrite signals above are written by the sender, so From is only
    // treated as a group address when something else corroborates it: From is
    // also a To address, or the List-ID is the Google Groups form of From
    // (group@domain -> group.domain).
    const fromAddress = canonicalAddress(from.address);
    const listIdForGroup = parseListId(firstHeader(headers, "List-ID"));
    const toMatches = to.some((address) => canonicalAddress(address) === fromAddress);
    const listMatches = listIdForGroup !== undefined && listIdForGroup === fromAddress.replace("@", ".");
    if (toMatches || listMatches) ownerAddresses.add(fromAddress);
  }
  const appearsFromOwner = isOwner(from?.address);

  const candidates: Array<[IdentitySource, MailAddress | undefined]> = [
    ["from", appearsFromOwner ? undefined : from],
    ["x-original-from", originalFrom],
    ["x-original-sender", originalSender],
    ["sender", parseAddress(firstHeader(headers, "Sender"))],
    ["reply-to", parseAddress(firstHeader(headers, "Reply-To"))],
  ];
  const real = candidates.find(([, value]) => value && !isOwner(value.address));

  const via = appearsFromOwner && from ? from : undefined;
  const displayName = real?.[1]?.name ?? viaName ?? (appearsFromOwner ? undefined : from?.name);

  // Google Groups add their own List-ID in the form <groupname.domain>; that
  // ID matches everything sent through the group, so it is never the newsletter's.
  const listId = parseListId(firstHeader(headers, "List-ID"));
  const groupListIds = new Set(
    [...ownerAddresses].map((address) => address.replace("@", ".")),
  );
  const ownListId = listId !== undefined && (isOwnerDomain(listId) || groupListIds.has(listId));

  // Only the topmost Authentication-Results header is added by the receiving
  // server; later ones can be forged by the sender. Only DKIM passes count.
  const receivingResults = allHeaders(headers, "Authentication-Results")[0] ?? "";
  const signingDomains = [
    ...new Set(
      receivingResults
        .split(";")
        .filter((part) => /^\s*dkim=pass\b/i.test(part))
        // header.d is a domain; header.i is an identity whose domain follows its last "@".
        .flatMap((part) =>
          [...part.matchAll(/header\.([di])=([^\s;]+)/g)].map((m) => {
            const value = m[1] === "i" ? (m[2] ?? "").slice((m[2] ?? "").lastIndexOf("@") + 1) : (m[2] ?? "");
            return /^[A-Za-z0-9.-]+$/.test(value) ? value.toLowerCase() : "";
          }),
        ),
    ),
  ].filter((d) => d && !isOwnerDomain(d));

  const returnPathDomain = allHeaders(headers, "Return-Path")
    .map((value) => parseAddress(value)?.address)
    .filter((address): address is string => !!address && !isOwner(address))
    .map(domainOf)
    .find((domain) => !isOwnerDomain(domain));

  const identity: SenderIdentity = {
    appearsFromOwner,
    signingDomains,
  };
  if (real?.[1]) {
    identity.address = real[1].address;
    identity.domain = domainOf(real[1].address);
    identity.source = real[0];
  }
  if (displayName) identity.displayName = displayName;
  if (listId && !ownListId) identity.listId = listId;
  if (via) identity.via = via;
  if (returnPathDomain) identity.returnPathDomain = returnPathDomain;
  return identity;
}

/** Lower-cases an address and removes a plus tag, so user+news@x.com matches user@x.com. */
export function canonicalAddress(address: string): string {
  const lower = address.toLowerCase();
  const at = lower.lastIndexOf("@");
  if (at < 0) return lower;
  return `${lower.slice(0, at).split("+")[0]}${lower.slice(at)}`;
}
