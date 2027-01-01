/**
 * A fake of the parts of the Firestore REST API (v1) the Firestore stores
 * use: beginTransaction, batchGet in a transaction, commit and rollback.
 * Transactions are optimistic here: a commit fails with 409 ABORTED when a
 * document it read changed since, as a real contended transaction can.
 */
interface StoredDoc {
  fields: Record<string, unknown>;
  version: number;
}

interface Transaction {
  reads: Map<string, number>;
  done: boolean;
}

export class FakeFirestore {
  readonly docs = new Map<string, StoredDoc>();
  readonly requests: string[] = [];
  readonly rolledBack: string[] = [];
  /** Called just before a commit is checked, to let a test change a document "concurrently" once. */
  beforeCommit: (() => void) | undefined;
  /** When set, the next commit is applied but answered 503, as when the reply is lost. */
  loseNextCommitReply = false;
  /** When set, the next commit is refused with 503 and nothing applied; its transaction stays open. */
  failNextCommit = false;
  /** When set, the next batchGet in a transaction answers 200 with an empty array. */
  emptyNextBatchGet = false;
  private readonly transactions = new Map<string, Transaction>();
  private next = 1;

  constructor(readonly database = "projects/p/databases/(default)") {}

  /** Writes a document directly, as another instance would. */
  put(name: string, fields: Record<string, unknown>): void {
    const old = this.docs.get(name);
    this.docs.set(name, { fields, version: (old?.version ?? 0) + 1 });
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (headers.get("authorization") !== "Bearer test-token") return json(401, { error: { status: "UNAUTHENTICATED" } });
    const path = decodeURIComponent(url.pathname.replace(/^\/v1\//, ""));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const prefix = `${this.database}/documents:`;
    if (init?.method !== "POST" || !path.startsWith(prefix)) return json(404, { error: { status: "NOT_FOUND" } });
    const op = path.slice(prefix.length);
    this.requests.push(op);
    if (op === "beginTransaction") {
      const id = Buffer.from(`tx${this.next++}`).toString("base64");
      this.transactions.set(id, { reads: new Map(), done: false });
      return json(200, { transaction: id });
    }
    if (op === "batchGet" && body.transaction === undefined) {
      return json(200, (body.documents as string[]).map((name) => {
        const doc = this.docs.get(name);
        return doc ? { found: { name, fields: doc.fields } } : { missing: name };
      }));
    }
    if (op === "runQuery") {
      const [{ collectionId }] = (body.structuredQuery as { from: [{ collectionId: string }] }).from;
      const under = `${this.database}/documents/${collectionId}/`;
      const found = [...this.docs].filter(([name]) => name.startsWith(under) && !name.slice(under.length).includes("/"));
      // Firestore answers an empty result with one element that holds no document.
      return json(200, found.length ? found.map(([name, doc]) => ({ document: { name, fields: doc.fields }, readTime: "t" })) : [{ readTime: "t" }]);
    }
    const tx = this.transactions.get(String(body.transaction));
    if (!tx || tx.done) return json(400, { error: { status: "INVALID_ARGUMENT", message: "bad transaction" } });
    if (op === "batchGet") {
      if (this.emptyNextBatchGet) {
        this.emptyNextBatchGet = false;
        return json(200, []);
      }
      const out = (body.documents as string[]).map((name) => {
        const doc = this.docs.get(name);
        tx.reads.set(name, doc?.version ?? 0);
        return doc ? { found: { name, fields: doc.fields } } : { missing: name };
      });
      return json(200, out);
    }
    if (op === "rollback") {
      tx.done = true;
      this.rolledBack.push(String(body.transaction));
      return json(200, {});
    }
    if (op === "commit") {
      if (this.failNextCommit) {
        this.failNextCommit = false;
        return json(503, { error: { status: "UNAVAILABLE" } });
      }
      tx.done = true;
      const hook = this.beforeCommit;
      this.beforeCommit = undefined;
      hook?.();
      for (const [name, version] of tx.reads) {
        if ((this.docs.get(name)?.version ?? 0) !== version) return json(409, { error: { status: "ABORTED", message: "contention" } });
      }
      for (const write of body.writes as { update?: { name: string; fields: Record<string, unknown> }; delete?: string }[]) {
        if (write.update) this.put(write.update.name, write.update.fields);
        else if (write.delete) this.docs.delete(write.delete);
      }
      if (this.loseNextCommitReply) {
        this.loseNextCommitReply = false;
        return json(503, { error: { status: "UNAVAILABLE" } });
      }
      return json(200, { commitTime: "2026-12-07T00:00:00Z" });
    }
    return json(404, { error: { status: "NOT_FOUND" } });
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
