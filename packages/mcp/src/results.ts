import { UNMANAGED_LISTED, type Change, type ImportPlan, type StoredGroup, type StoredRule } from "@sifter/app";

/**
 * What a tool answers. `summary` is Sifter's own wording and holds nothing
 * from an email; text from mail is only in the data, under `untrustedMail`.
 */
export interface Answer {
  summary: string;
  data: Record<string, unknown>;
}

/** An answer as MCP wants it: the data once for clients that read it as JSON, and once as text for those that don't. */
export function toResult({ summary, data }: Answer) {
  return {
    content: [
      { type: "text" as const, text: summary },
      { type: "text" as const, text: JSON.stringify(data) },
    ],
    structuredContent: data,
  };
}

/** A call that didn't do what was asked. The text is Sifter's own wording, with nothing from an email or a rule's name in it. */
export const toError = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

/** A refusal whose reason may quote a rule, a group or a sender, whose names can come from an email, so it is data. */
export const toRefusal = (reason: string) => ({ ...toResult({ summary: "Sifter couldn't do this. Tell the person the reason in the data.", data: { reason } }), isError: true });

export function ruleData(rule: StoredRule) {
  const { id, name, criteria, actions, group, enforcement, filterIds, changeId } = rule;
  return { ruleId: id, name, criteria, actions, ...(group ? { group } : {}), enforcedBy: enforcement, gmailFilterIds: filterIds, lastChangeId: changeId };
}

export function groupData({ name, members, actions, filterIds }: StoredGroup) {
  return { name, members, actions, gmailFilterIds: filterIds };
}

export function changeData(change: Change) {
  const { preview, before, member, result } = change;
  return {
    changeId: change.id,
    kind: change.kind,
    status: change.status,
    version: change.version,
    rule: change.rule,
    ...(before ? { ruleBefore: ruleData(before) } : {}),
    ...(member ? { member } : {}),
    enforcedBy: change.enforcement,
    alsoAppliesToInboxMail: change.processInbox,
    gmailSearch: preview.query,
    matchesNow: preview.total,
    ...(preview.checkedNewest ? { checkedOnlyNewest: preview.checkedNewest } : {}),
    ...(change.status === "pending" ? { expiresAt: new Date(change.expiresAt).toISOString() } : {}),
    warnings: warnings(change),
    ...(result ? { gmailFilterIds: result.filterIds, inboxMessagesUpdated: result.processed } : {}),
    untrustedMail: {
      samples: preview.samples,
      newest: preview.rows.map(({ found: _found, ...row }) => row),
    },
  };
}

/** What the person should know before they confirm. Sifter's own words, without any from mail. */
function warnings(change: Change): string[] {
  return [
    ...(change.missesRepliedTo ? [`The rule doesn't match the message it was made from${change.missesRepliedTo.length ? `: ${change.missesRepliedTo.join(", ")}` : ""}.`] : []),
    ...(change.movedFromSubject !== undefined ? ["The message doesn't have the rule's words in its subject, so the rule looks for them in the whole email."] : []),
    ...(change.droppedTo ? ["Sifter left out a recipient that only repeated the rule's sender."] : []),
    ...(change.unusedWords ? ["Words the command has in quotes aren't used by the rule."] : []),
    ...(change.reliesOnHeader ? ["Little but a header narrows this rule, and some headers are on nearly all mail."] : []),
    ...(change.earlierFilterStays ? ["A Gmail filter that existed before the rule goes on doing what the rule did; Sifter never deletes it."] : []),
    ...(change.status === "pending" && !change.preview.total && !change.missesRepliedTo ? ["No email matches this rule now."] : []),
  ];
}

export function planData(plan: ImportPlan) {
  const named = (ids: readonly string[]) => ids.map((id) => plan.ruleNames[id] ?? id);
  return {
    planId: plan.id,
    status: plan.status,
    version: plan.version,
    expiresAt: new Date(plan.expiresAt).toISOString(),
    gmailFiltersNow: plan.plan.before,
    gmailFiltersAfter: plan.plan.after,
    items: plan.plan.items.map((i) => ({ number: i.number, kind: i.kind, canBeApplied: i.approvable, removes: named(i.remove), related: named(i.related), ...(i.group ? { newGroup: i.group } : {}) })),
    mergesLeftOut: plan.plan.mergesLeftOut,
    leftAlone: { total: plan.unmanaged.length, first: plan.unmanaged.slice(0, UNMANAGED_LISTED) },
    backupFileIds: plan.backupFileIds,
    ...(plan.progress ? { applied: plan.progress.applied, skipped: plan.progress.skipped } : {}),
    ...(plan.undo?.groupsKept ? { groupsKept: plan.undo.groupsKept } : {}),
  };
}
