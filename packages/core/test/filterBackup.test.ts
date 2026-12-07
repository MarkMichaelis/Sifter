import { describe, expect, it } from "vitest";
import { filtersToJson, filtersToXml, type ExistingFilter } from "../src/index.js";

const filters: ExistingFilter[] = [
  {
    id: "f1",
    criteria: { from: "a@b.example OR c@d.example", query: "list:news.example", negatedQuery: "urgent", hasAttachment: true, size: 1000, sizeComparison: "larger" },
    addLabels: ["Receipts & Bills", "STARRED", "IMPORTANT", "CATEGORY_PROMOTIONS"],
    removeLabels: ["INBOX", "UNREAD"],
  },
  { id: "f2", criteria: { subject: 'say "hi" <now>', excludeChats: true }, addLabels: ["TRASH"], removeLabels: ["SPAM", "IMPORTANT"], forward: "someone@else.example" },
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

  it("writes one entry per user label, since Gmail's format holds one label per filter", () => {
    const xml = filtersToXml([{ id: "f", criteria: { from: "a@b.example" }, addLabels: ["One", "Two"], removeLabels: [] }], "t");
    expect(xml.match(/<entry>/g)).toHaveLength(2);
    expect(xml).toContain("value='One'");
    expect(xml).toContain("value='Two'");
  });
});
