import type { RewriteChange, RewritePlan, RewriteRuleState, RewriteStore } from "@sifter/app";
import { SEEN_MS } from "@sifter/app";
import { CHANGES_COLLECTION, documentId, FirestoreDocuments, PROCESSED_RETENTION_MS, readJson, SETTINGS_COLLECTION, type Fields } from "./firestoreStore.js";

/**
 * The subcollections of an account's document for rewrite rules: what was
 * decided about each email, and when each item (a home) was last seen. Both
 * have a TTL policy on `expireAt` (infra/Setup-GoogleCloud.ps1).
 */
export const REWRITE_PLANS_COLLECTION = "rewritePlans";
export const REWRITE_SEEN_COLLECTION = "rewriteSeen";

/** Rewrite rules' state in Firestore (spec: Rewrite rules). Listing IDs are stored only as keyed hashes, and no email text at all. */
export class FirestoreRewriteStore extends FirestoreDocuments implements RewriteStore {
  async listRules(account: string): Promise<RewriteRuleState[]> {
    const [doc] = await this.read([this.rulesDoc(account)]);
    return readJson<RewriteRuleState[]>(doc) ?? [];
  }

  async updateRule(account: string, rewriter: string, update: (state: RewriteRuleState) => RewriteRuleState): Promise<RewriteRuleState> {
    const name = this.rulesDoc(account);
    return this.transaction([name], ([doc]) => {
      const states = readJson<RewriteRuleState[]>(doc) ?? [];
      const next = update(states.find((s) => s.rewriter === rewriter) ?? { rewriter });
      const json = JSON.stringify([...states.filter((s) => s.rewriter !== rewriter), next]);
      return { writes: [{ update: { name, fields: { json: { stringValue: json } } } }], result: next };
    });
  }

  async getChange(account: string, id: string): Promise<RewriteChange | undefined> {
    return readJson<RewriteChange>((await this.read([this.changeDoc(account, id)]))[0]);
  }

  async createChange(change: RewriteChange): Promise<RewriteChange> {
    return this.createIfAbsent(this.changeDoc(change.account, change.id), change, changeFields);
  }

  async putChangeStatus(account: string, id: string, status: RewriteChange["status"]): Promise<void> {
    await this.patch<RewriteChange>(this.changeDoc(account, id), { status }, changeFields);
  }

  async getPlan(account: string, key: string): Promise<RewritePlan | undefined> {
    return readJson<RewritePlan>((await this.read([this.planDoc(account, key)]))[0]);
  }

  async createPlan(account: string, plan: RewritePlan): Promise<RewritePlan> {
    return this.createIfAbsent(this.planDoc(account, plan.key), plan, planFields);
  }

  async updatePlan(account: string, key: string, change: Partial<Pick<RewritePlan, "copyId" | "status">>): Promise<void> {
    await this.patch<RewritePlan>(this.planDoc(account, key), change, planFields);
  }

  async lastSeen(account: string, items: readonly string[]): Promise<Map<string, number>> {
    if (!items.length) return new Map();
    const docs = await this.read(items.map((i) => this.seenDoc(account, i)));
    return new Map(items.flatMap((item, i) => (docs[i]?.last?.integerValue === undefined ? [] : [[item, Number(docs[i].last.integerValue)]])));
  }

  async recordSeen(account: string, items: readonly string[], at: number): Promise<void> {
    if (!items.length) return;
    const names = items.map((i) => this.seenDoc(account, i));
    await this.transaction(names, (docs) => ({
      writes: names.map((name, i) => {
        const before = docs[i];
        const first = Math.min(at, Number(before?.first?.integerValue ?? at));
        const last = Math.max(at, Number(before?.last?.integerValue ?? at));
        const fields: Fields = { first: { integerValue: String(first) }, last: { integerValue: String(last) }, expireAt: { timestampValue: new Date(last + SEEN_MS).toISOString() } };
        return { update: { name, fields } };
      }),
      result: undefined,
    }));
  }

  private createIfAbsent<T>(name: string, record: T, fieldsOf: (record: T) => Fields): Promise<T> {
    return this.transaction([name], ([doc]) => {
      const stored = readJson<T>(doc);
      return stored ? { writes: [], result: stored } : { writes: [{ update: { name, fields: fieldsOf(record) } }], result: record };
    });
  }

  private patch<T>(name: string, change: Partial<T>, fieldsOf: (record: T) => Fields): Promise<void> {
    return this.transaction([name], ([doc]) => {
      const stored = readJson<T>(doc);
      if (!stored) throw new Error("The stored rewrite record is gone.");
      return { writes: [{ update: { name, fields: fieldsOf({ ...stored, ...change }) } }], result: undefined };
    });
  }

  private rulesDoc(account: string): string {
    return `${this.accountDoc(account)}/${SETTINGS_COLLECTION}/rewriteRules`;
  }

  /** Beside the other changes, under a name of its own, so a change of one kind is never read as the other. */
  private changeDoc(account: string, id: string): string {
    return `${this.accountDoc(account)}/${CHANGES_COLLECTION}/${documentId(`rewrite:${id}`)}`;
  }

  private planDoc(account: string, key: string): string {
    return `${this.accountDoc(account)}/${REWRITE_PLANS_COLLECTION}/${documentId(key)}`;
  }

  private seenDoc(account: string, item: string): string {
    return `${this.accountDoc(account)}/${REWRITE_SEEN_COLLECTION}/${documentId(item)}`;
  }
}

/** A preview nobody answered is forgotten, and a list of trashed emails after its time; an applied change stays for undo, and so does a request to approve a new version. */
function changeFields(change: RewriteChange): Fields {
  const fields: Fields = { json: { stringValue: JSON.stringify(change) } };
  if ((change.status === "pending" || change.kind === "list") && change.expiresAt !== undefined) fields["expireAt"] = { timestampValue: new Date(change.expiresAt + PROCESSED_RETENTION_MS).toISOString() };
  return fields;
}

function planFields(plan: RewritePlan): Fields {
  return { json: { stringValue: JSON.stringify(plan) }, expireAt: { timestampValue: new Date(plan.expiresAt).toISOString() } };
}
