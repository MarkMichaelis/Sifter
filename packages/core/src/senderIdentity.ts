import {
  allHeaders,
  domainOf,
  firstHeader,
  parseAddress,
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
  const ownerAddresses = new Set(owner.addresses.map((a) => a.toLowerCase()));
  const ownerDomains = new Set([...ownerAddresses].map(domainOf));
  const isOwner = (address: string | undefined) => !!address && ownerAddresses.has(address.toLowerCase());
  const isOwnerDomain = (domain: string | undefined) =>
    !!domain && [...ownerDomains].some((d) => domain === d || domain.endsWith(`.${d}`));

  const from = parseAddress(firstHeader(headers, "From"));
  // A From address that is also where the message was delivered (a group or
  // forwarding address rewriting From) says nothing about the real sender,
  // even if it isn't in the configured owner list.
  const recipients = ["To", "Delivered-To", "X-Original-To"].flatMap((name) =>
    allHeaders(headers, name).flatMap((value) => value.split(",").flatMap((part) => parseAddress(part)?.address ?? [])),
  );
  for (const recipient of recipients) ownerAddresses.add(recipient);
  const appearsFromOwner = isOwner(from?.address);

  const candidates: Array<[IdentitySource, MailAddress | undefined]> = [
    ["from", appearsFromOwner ? undefined : from],
    ["x-original-from", parseAddress(firstHeader(headers, "X-Original-From"))],
    ["x-original-sender", parseAddress(firstHeader(headers, "X-Original-Sender"))],
    ["sender", parseAddress(firstHeader(headers, "Sender"))],
    ["reply-to", parseAddress(firstHeader(headers, "Reply-To"))],
  ];
  const real = candidates.find(([, value]) => value && !isOwner(value.address));

  const via = appearsFromOwner && from ? from : undefined;
  const viaName = from?.name ? VIA_PATTERN.exec(from.name)?.[1]?.trim() : undefined;
  const displayName = real?.[1]?.name ?? viaName ?? (appearsFromOwner ? undefined : from?.name);

  const listId = parseListId(firstHeader(headers, "List-ID"));
  const ownListId = listId !== undefined && isOwnerDomain(listId);

  const signingDomains = [
    ...new Set(
      allHeaders(headers, "Authentication-Results").flatMap((value) =>
        [...value.matchAll(/header\.[di]=@?([A-Za-z0-9.-]+)/g)].map((m) => (m[1] ?? "").toLowerCase()),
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
