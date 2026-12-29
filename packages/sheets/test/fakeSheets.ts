/**
 * A minimal in-memory Sheets REST API for tests: values get, update and
 * append (RAW only), spreadsheet create, and batchUpdate addSheet. Cells are kept as strings, as
 * RAW input stores them.
 */
export class FakeSheets {
  readonly spreadsheets = new Map<string, Map<string, string[][]>>();
  readonly requests: Array<{ method: string; url: URL; body: unknown }> = [];
  private nextId = 1;

  tab(spreadsheetId: string, name: string): string[][] {
    const tabs = this.spreadsheets.get(spreadsheetId);
    if (!tabs?.has(name)) throw new Error(`no tab ${name}`);
    return tabs.get(name)!;
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.requests.push({ method, url, body });
    if (!String(new Headers(init?.headers).get("authorization")).startsWith("Bearer ")) return json({ error: { message: "no token" } }, 401);

    if (method === "POST" && url.pathname === "/v4/spreadsheets") {
      const id = `sheet-${this.nextId++}`;
      const tabs = new Map<string, string[][]>();
      type CreateSheet = { properties: { title: string }; data?: { rowData?: { values?: { userEnteredValue?: { stringValue?: string } }[] }[] }[] };
      for (const sheet of (body as { sheets: CreateSheet[] }).sheets) {
        const rows = (sheet.data?.[0]?.rowData ?? []).map((r) => (r.values ?? []).map((v) => v.userEnteredValue?.stringValue ?? ""));
        tabs.set(sheet.properties.title, rows);
      }
      this.spreadsheets.set(id, tabs);
      return json({ spreadsheetId: id });
    }
    const batch = /^\/v4\/spreadsheets\/([^/:]+):batchUpdate$/.exec(url.pathname);
    if (method === "POST" && batch) {
      const tabs = this.spreadsheets.get(decodeURIComponent(batch[1]!));
      if (!tabs) return json({ error: { message: "Requested entity was not found." } }, 404);
      for (const request of (body as { requests: { addSheet?: { properties: { title: string } } }[] }).requests) {
        const title = request.addSheet?.properties.title;
        if (!title) return json({ error: { message: "unsupported request" } }, 400);
        if (tabs.has(title)) return json({ error: { message: `Invalid requests[0].addSheet: A sheet with the name "${title}" already exists.` } }, 400);
        tabs.set(title, []);
      }
      return json({ replies: [] });
    }
    const match = /^\/v4\/spreadsheets\/([^/]+)\/values\/([^:]+)(:append)?$/.exec(url.pathname);
    if (!match) return json({ error: { message: "unknown" } }, 404);
    const tabs = this.spreadsheets.get(decodeURIComponent(match[1]!));
    if (!tabs) return json({ error: { message: "Requested entity was not found." } }, 404);
    const range = decodeURIComponent(match[2]!);
    const [tabName, cells] = range.split("!") as [string, string | undefined];
    const rows = tabs.get(tabName);
    if (!rows) return json({ error: { message: `Unable to parse range: ${range}` } }, 400);
    if (method !== "GET" && url.searchParams.get("valueInputOption") !== "RAW") return json({ error: { message: "RAW only" } }, 400);

    if (method === "GET") {
      // Like the real API: trailing empty cells and rows are left out, and so is `values` when nothing is left.
      // Only the range's columns, and its rows when it names them (A:G or A5:G5).
      const [, first, last, end] = /^A(\d*):([A-Z])(\d*)$/.exec(cells ?? "") ?? [];
      if (!last) return json({ error: { message: `Unable to parse range: ${range}` } }, 400);
      const trimmed = rows.slice(first ? Number(first) - 1 : 0, end ? Number(end) : undefined).map((r) => {
        const copy = r.slice(0, last.charCodeAt(0) - 64);
        while (copy.length && copy.at(-1) === "") copy.pop();
        return copy;
      });
      while (trimmed.length && trimmed.at(-1)!.length === 0) trimmed.pop();
      return json(trimmed.length ? { range, values: trimmed } : { range });
    }
    const values = (body as { values: unknown[][] }).values.map((r) => r.map((c) => String(c)));
    if (match[3]) {
      rows.push(...values);
      return json({ updates: { updatedRows: values.length } });
    }
    // An update of one row range such as A5:J5.
    const row = Number(/^A(\d+)/.exec(cells ?? "")?.[1]);
    if (!row) return json({ error: { message: "bad range" } }, 400);
    while (rows.length < row) rows.push([]);
    rows[row - 1] = values[0]!;
    return json({ updatedRows: 1 });
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}
