import { describe, expect, it } from "vitest";
import { isNotionHost, normalizeNotionId, notionIdFromUrl } from "../notion-url";

const ID = "2388fca69d60814a94fbd146666634df";
const DASHED = "2388fca6-9d60-814a-94fb-d146666634df";

describe("notionIdFromUrl", () => {
  it("reads the id from every Notion host", () => {
    expect(notionIdFromUrl(`https://www.notion.so/${ID}`)).toBe(DASHED);
    expect(notionIdFromUrl(`https://app.notion.com/p/Engineering-Guideline-${ID}`)).toBe(DASHED);
    expect(notionIdFromUrl(`https://www.notion.com/acme/${ID}`)).toBe(DASHED);
    expect(notionIdFromUrl(`https://acme.notion.site/Public-${ID}`)).toBe(DASHED);
  });

  it("reads a slug whose title ends in hex letters", () => {
    // "Guideline" and "Facade" end in hex characters: the id is still the last 32.
    expect(notionIdFromUrl(`https://www.notion.so/acme/Engineering-Guideline-${ID}`)).toBe(DASHED);
    expect(notionIdFromUrl(`https://www.notion.so/Facade-${ID}`)).toBe(DASHED);
    expect(notionIdFromUrl(`https://www.notion.so/Facade${ID}`)).toBe(DASHED);
  });

  it("takes a peek page (?p=) over the path, and a dashed id in the path", () => {
    const other = "11111111111141118111111111111111";
    expect(notionIdFromUrl(`https://www.notion.so/acme/${ID}?p=${other}&pm=s`)).toBe(normalizeNotionId(other));
    expect(notionIdFromUrl(`https://www.notion.so/${DASHED}#heading`)).toBe(DASHED);
  });

  it("ignores other hosts, other schemes and URLs without an id", () => {
    expect(notionIdFromUrl(`https://example.com/${ID}`)).toBeNull();
    expect(notionIdFromUrl(`https://notion.so.example.com/${ID}`)).toBeNull();
    expect(notionIdFromUrl(`javascript://www.notion.so/${ID}`)).toBeNull();
    expect(notionIdFromUrl("https://www.notion.so/acme")).toBeNull();
    expect(notionIdFromUrl(`https://www.notion.so/${ID}/edit`)).toBeNull();
    expect(notionIdFromUrl("not a url")).toBeNull();
  });
});

describe("isNotionHost", () => {
  it("accepts Notion's domains and their subdomains only", () => {
    expect(isNotionHost("notion.so")).toBe(true);
    expect(isNotionHost("app.notion.com")).toBe(true);
    expect(isNotionHost("acme.notion.site")).toBe(true);
    expect(isNotionHost("evilnotion.so")).toBe(false);
    expect(isNotionHost("notion.so.evil.com")).toBe(false);
  });
});
