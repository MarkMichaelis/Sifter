import { getDomain, getPublicSuffix } from "tldts";

/** Second-level labels under a country code that are public suffixes (co.uk, com.au and the like). */
const PUBLIC_SECOND_LEVEL = new Set(["co", "com", "org", "net", "ac", "gov", "edu", "ne", "or", "go", "gv", "mil", "ltd", "plc", "me", "sch", "nhs", "nom", "police"]);
/** Other public suffixes, where anyone can have a name of their own (also on the Public Suffix List, checked as well). */
const PUBLIC_SUFFIXES = new Set([
  "uk.com", "us.com", "eu.com", "gb.net", "uk.net", "jpn.com", "za.com",
  "github.io", "gitlab.io", "herokuapp.com", "netlify.app", "vercel.app", "pages.dev", "web.app",
  "firebaseapp.com", "appspot.com", "blogspot.com", "azurewebsites.net", "cloudfront.net", "amazonaws.com",
]);
/** The list's private section counts too: a platform such as github.io is just as shared. */
const WHOLE_LIST = { allowPrivateDomains: true };

/**
 * A domain where anyone can have a name of their own: on the Public Suffix
 * List (its private section too, such as github.io), or on the hand-kept
 * lists, which stay so a list update can never drop one (decision 59).
 */
export function isPublicSuffix(domain: string): boolean {
  const name = domain.toLowerCase();
  const labels = name.split(".");
  if (PUBLIC_SUFFIXES.has(name) || (labels.length === 2 && labels[1]!.length === 2 && PUBLIC_SECOND_LEVEL.has(labels[0]!))) return true;
  return getPublicSuffix(name, WHOLE_LIST) === name;
}

/** The name someone registered that this domain is or sits under, if any: one label below its public suffix. */
export function registrableDomain(domain: string): string | undefined {
  return getDomain(domain, WHOLE_LIST) ?? undefined;
}
