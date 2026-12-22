// PolyForm Noncommercial License 1.0.0 — see LICENSE
// Trimming of outdated OpenCode notices inside compressed spans.

import { describe, expect, it } from "bun:test";
import { contextFromHost, contextToHost, type V2Message } from "../adapters/opencode-v2/map.js";
import { trimNotices, withTrimmedNotices } from "../adapters/opencode-v2/notices.js";

const user = (id: string): V2Message => ({ id, role: "user", content: [{ type: "text", text: id }] });
const notice = (...sections: string[]): V2Message => ({ role: "system", content: [{ type: "text", text: sections.join("\n\n") }] });

const date = (day: number) => `Today's date is now: Tue Dec ${day} 2026`;
const fullCatalog = (name: string) => [
  "The Code Mode tool catalog has changed. This catalog supersedes the previous Code Mode tool catalog.",
  "", "# Code Mode", "", "Use the `execute` tool to call the tools listed below.", "",
  "## Available tools", "", `- ${name} (1 tool)`, `  - tools.${name}({`, "  query: string,", "}): Promise<unknown> // Run it.",
].join("\n");
/** Wording of OpenCode 2.6.6; `fullCatalog` is the older one still stored in long chats. */
const currentCatalog = (name: string) => [
  "Code Mode catalog updated. This catalog replaces the previous one:",
  "", "# Code Mode", "", "The tools listed below only work inside `execute`.", "",
  "## Tools", "", `- tools.${name}({`, "  query: string,", "}): Promise<unknown> // Run it.", "",
  "## Namespaces", "", "A namespace is not a tool. Call `search({ namespace })` to find its tools.", "", "- browser",
].join("\n");
const catalogDelta = (name: string) => [
  "Code Mode catalog updated.", "", "Added or updated namespaces (replaces any earlier entry):", `- ${name}`,
].join("\n");
const addSkill = (...ids: string[]) => ["New skills are available in addition to those previously listed:",
  ...ids.flatMap(id => ["  <skill>", `    <id>${id}</id>`, "    <description>Use it.</description>", "  </skill>"])].join("\n");
const removeSkill = (...ids: string[]) => `The following skill IDs are no longer available and must not be used: ${ids.join(", ")}.`;
const addServer = (name: string) => ["New MCP server instructions are available in addition to those previously listed:",
  `  <server name="${name}">`, "    First paragraph.", "", "    Second paragraph.", "  </server>"].join("\n");
const diff = (line: string) => `The instructions from /repo/AGENTS.md changed. Here's the diff:\n\`\`\`diff\n@@ -1 +1 @@\n${line}\n\`\`\``;

/** Place each notice between two hidden messages and return what is left of each. */
function trimHidden(...notices: V2Message[]): Array<string | undefined> {
  const messages = [user("u0"), ...notices.flatMap((item, index) => [item, user(`u${index + 1}`)]), user("tail")];
  const hidden = new Set(notices.map((_, index) => `u${index}`).concat(`u${notices.length}`));
  const trimmed = trimNotices(messages, hidden);
  return notices.map((_, index) => trimmed.get(1 + index * 2));
}

describe("trimNotices", () => {
  it("drops dates and catalogs that a later hidden notice replaces", () => {
    expect(trimHidden(
      notice(fullCatalog("old"), date(1)),
      notice(catalogDelta("browser")),
      notice(currentCatalog("current"), date(2)),
      notice(catalogDelta("rune"), date(3)),
    )).toEqual(["", "", currentCatalog("current"), undefined]);
  });

  it("keeps partial catalog updates that no full catalog replaces", () => {
    expect(trimHidden(notice(catalogDelta("a")), notice(catalogDelta("a")))).toEqual([undefined, undefined]);
  });

  it("drops a list update only when later updates name every entry in it", () => {
    expect(trimHidden(
      notice(addSkill("browser")),
      notice(addSkill("browser", "widgets")),
      notice(addServer("rune")),
      notice(removeSkill("browser")),
      notice("Instructions for the following MCP servers are no longer available: rune."),
    )).toEqual(["", undefined, "", undefined, undefined]);
  });

  it("keeps instruction diffs and rewrites a mixed notice around them", () => {
    const change = diff("+Today's date is now: never");
    expect(trimHidden(notice(date(1), change, removeSkill("x")), notice(date(2)))).toEqual([
      `${change}\n\n${removeSkill("x")}`, undefined,
    ]);
  });

  it("does not parse anything after text of unknown shape", () => {
    const quoted = `New instructions apply from: /repo/AGENTS.md\n${date(1)}`;
    expect(trimHidden(notice(quoted), notice(date(2)))).toEqual([undefined, undefined]);
    expect(trimHidden(notice(`You are no longer the plan agent.\n\n${date(1)}`), notice(date(2)))).toEqual([undefined, undefined]);
  });

  it("stays unchanged when notices arrive after the hidden span", () => {
    const messages = [user("u0"), notice(date(1)), user("u1"), notice(date(2)), user("u2"), user("tail")];
    const hidden = new Set(["u0", "u1", "u2"]);
    const before = trimNotices(messages, hidden);
    expect([...before]).toEqual([[1, ""]]);
    const appended = [...messages, notice(date(3)), user("next"), notice(fullCatalog("new"))];
    expect([...trimNotices(appended, hidden)]).toEqual([...before]);
    expect(trimNotices(messages, new Set(["u0"])).size).toBe(0);
    expect(trimNotices(messages, new Set()).size).toBe(0);
  });
});

describe("withTrimmedNotices", () => {
  it("removes or rewrites trimmed notices and keeps the others as the same objects", () => {
    const change = diff("+new rule");
    const messages = [user("u0"), notice(date(1)), user("u1"), notice(date(2), change), user("u2"), notice(date(3)), user("u3"), user("tail")];
    const plan = contextToHost(messages, { sessionID: "s" });
    expect(withTrimmedNotices(plan, new Map())).toBe(plan);
    const trimmed = trimNotices(messages, new Set(["u0", "u1", "u2", "u3"]));
    const out = contextFromHost(plan.entries.slice(-1), withTrimmedNotices(plan, trimmed));
    expect(out.map(message => (message.content[0] as { text?: string }).text)).toEqual([change, date(3), "tail"]);
    expect(out[1]).toBe(messages[5]);
    expect(out[0].role).toBe("system");
  });
});
