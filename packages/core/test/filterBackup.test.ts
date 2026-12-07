import { describe, expect, it } from "vitest";
import { filtersToJson, filtersToXml, type ExistingFilter } from "../src/index.js";

const filters: ExistingFilter[] = [
  {
    id: "f1",
    criteria: { from: "a@b.example OR c@d.example", query: "list:news.example", negatedQuery: "urgent", hasAttachment: true, size: 1000, sizeComparison: "larger" },
    addLabels: [{ id: "Label_1", name: "Receipts & Bills" }, { id: "STARRED" }, { id: "IMPORTANT" }, { id: "CATEGORY_PROMOTIONS" }],
    removeLabels: [{ id: "INBOX" }, { id: "UNREAD" }],
  },
  { id: "f2", criteria: { subject: 'say "hi" <now>', excludeChats: true }, addLabels: [{ id: "TRASH" }], removeLabels: [{ id: "SPAM" }, { id: "IMPORTANT" }], forward: "someone@else.example" },
];

describe("backing up existing filters", () => {
  it("writes JSON that keeps every field of every filter", () => {
    const parsed = JSON.parse(filtersToJson(filters, "2026-12-07T00:00:00.000Z"));
    expect(parsed).toEqual({ exportedAt: "2026-12-07T00:00:00.000Z", filters });
  });

  it("writes XML in Gmail's own import format, escaping values", () => {
    const xml = filtersToXml(filters, "2026-12-07T00:00:00.000Z");
    expect(xml).toMatch(/^<\?xml version='1\.0' encoding='UTF-8'\?>\n<feed xmlns='http:\/\/www\.w3\.org\/2005\/Atom' xmlns:apps='http:\/\/schemas\.google\.com\/apps\/2006'>/);
    expect(xml.match(/<entry>/g)).toHaveLength(2);
    for (const property of [
      "<apps:property name='from' value='a@b.example OR c@d.example'/>",
      "<apps:property name='hasTheWord' value='list:news.example'/>",
      "<apps:property name='doesNotHaveTheWord' value='urgent'/>",
      "<apps:property name='hasAttachment' value='true'/>",
      "<apps:property name='size' value='1000'/>",
      "<apps:property name='sizeOperator' value='s_sl'/>",
      "<apps:property name='sizeUnit' value='s_sb'/>",
      "<apps:property name='label' value='Receipts &amp; Bills'/>",
      "<apps:property name='shouldStar' value='true'/>",
      "<apps:property name='shouldAlwaysMarkAsImportant' value='true'/>",
      "<apps:property name='smartLabelToApply' value='^smartlabel_promo'/>",
      "<apps:property name='shouldArchive' value='true'/>",
      "<apps:property name='shouldMarkAsRead' value='true'/>",
      "<apps:property name='subject' value='say &quot;hi&quot; &lt;now&gt;'/>",
      "<apps:property name='excludeChats' value='true'/>",
      "<apps:property name='shouldTrash' value='true'/>",
      "<apps:property name='shouldNeverSpam' value='true'/>",
      "<apps:property name='shouldNeverMarkAsImportant' value='true'/>",
      "<apps:property name='forwardTo' value='someone@else.example'/>",
    ]) {
      expect(xml).toContain(property);
    }
  });

  it("writes one entry per user label, since Gmail's format holds one label per filter, forwarding only once", () => {
    const xml = filtersToXml(
      [{ id: "f", criteria: { from: "a@b.example" }, addLabels: [{ id: "Label_1", name: "One" }, { id: "Label_2", name: "Two" }], removeLabels: [], forward: "x@y.example" }],
      "t",
    );
    expect(xml.match(/<entry>/g)).toHaveLength(2);
    expect(xml).toContain("value='One'");
    expect(xml).toContain("value='Two'");
    expect(xml.match(/forwardTo/g)).toHaveLength(1);
  });

  it("leaves out a label that no longer exists, rather than creating one named by its old ID", () => {
    const xml = filtersToXml([{ id: "f", criteria: { from: "a@b.example" }, addLabels: [{ id: "Label_gone" }, { id: "CATEGORY_UPDATES" }], removeLabels: [] }], "t");
    expect(xml).not.toContain("Label_gone");
    expect(xml).toContain("^smartlabel_notification");
  });

  it("keeps the file well-formed whatever a filter's text holds", () => {
    const xml = filtersToXml([{ id: "f", criteria: { subject: "a\u000bb\tc\nd", size: 5, sizeComparison: "unspecified" as never }, addLabels: [], removeLabels: [] }], "t");
    expect(xml).toContain("value='ab&#9;c&#10;d'");
    expect(xml).not.toContain("sizeOperator");
  });
});
