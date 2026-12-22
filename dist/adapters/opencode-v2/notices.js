const CATALOG_FULL = /^(?:# Code Mode$|Code Mode catalog updated\. This catalog replaces |The Code Mode tool catalog has changed\. This catalog supersedes )/;
const CATALOG_DELTA = /^(?:Code Mode catalog updated\.|The Code Mode tool catalog has changed\.)$/;
const CATALOG_HEADING = /^## (?:Available tools|Code Mode tools|Tools|Namespaces)/;
/** Column-0 lines the host writes inside a catalog listing. */
const CATALOG_LINE = /^(?:$|[ \t})]|- |## (?:Tools|Namespaces)$|A namespace is not a tool\.|Added or updated |New tools are available|Changed tool listings |The following (?:tools?|tool namespaces?) |Other tools|More tools |No other tools|Every other tool |Signatures removed|Namespaces? |No longer listed)/;
const SKILLS_REMOVED = /^The following skill IDs are no longer available and must not be used: (.+)\.$/;
const MCP_REMOVED = /^Instructions for the following MCP servers are no longer available: (.+)\.$/;
/** End of the indented block after `at`, or undefined unless it closes with `closing`. */
function indentedBlock(lines, at, closing) {
    let end = at + 1;
    while (end < lines.length && (lines[end] === "" || /^\s/.test(lines[end])))
        end++;
    while (lines[end - 1].trim() === "")
        end--;
    return lines[end - 1].trim() === closing ? end : undefined;
}
function through(lines, at, closing) {
    const last = lines.indexOf(closing, at + 1);
    return last === -1 ? undefined : last + 1;
}
/** The host-written section starting at `at`, or undefined when its shape is unknown. */
function matchSection(lines, at) {
    const line = lines[at];
    const namedBy = (end, pattern) => [...lines.slice(at, end).join("\n").matchAll(pattern)].map(match => match[1]);
    if (/^Today's date is now: ./.test(line))
        return { end: at + 1, source: "date", replaces: true };
    if (/^Prefer .+ over generic system temporary directories such as \/tmp; .+\.$/.test(line)) {
        return { end: at + 1, source: "temp-dir", replaces: true };
    }
    if (line === "The environment you are running in is now:") {
        return { end: through(lines, at, "</env>"), source: "environment", replaces: true };
    }
    const removedSkills = SKILLS_REMOVED.exec(line);
    if (removedSkills)
        return { end: at + 1, source: "skills", ids: removedSkills[1].split(", ") };
    if (line.startsWith("The available skills have changed. This list supersedes ")) {
        return { end: through(lines, at, "</available_skills>"), source: "skills", replaces: true };
    }
    if (line.startsWith("New skills are available in addition ") || line.startsWith("The following skills have changed. ")) {
        const end = indentedBlock(lines, at, "</skill>");
        return { end, source: "skills", ids: namedBy(end, /<id>([^<]+)<\/id>/g) };
    }
    const removedServers = MCP_REMOVED.exec(line);
    if (removedServers)
        return { end: at + 1, source: "mcp", ids: removedServers[1].split(", ") };
    if (line.startsWith("The available MCP server instructions have changed. This list supersedes ")) {
        return { end: through(lines, at, "</mcp_instructions>"), source: "mcp", replaces: true };
    }
    if (line.startsWith("New MCP server instructions are available ") || line.startsWith("The following MCP server instructions have changed. ")) {
        const end = indentedBlock(lines, at, "</server>");
        return { end, source: "mcp", ids: namedBy(end, /<server name="([^"]+)"/g) };
    }
    const full = CATALOG_FULL.test(line);
    if (full || CATALOG_DELTA.test(line)) {
        let end = at + 1;
        if (full) {
            while (end < lines.length && !CATALOG_HEADING.test(lines[end]))
                end++;
            if (end === lines.length)
                return undefined;
            end++;
        }
        while (end < lines.length && CATALOG_LINE.test(lines[end]))
            end++;
        return { end, source: "catalog", replaces: full };
    }
    // Instruction diffs build on each other, so they always stay.
    if (/^The instructions from .+ changed\. Here's the diff:$/.test(line) && lines[at + 1] === "```diff") {
        return { end: through(lines, at + 1, "```") };
    }
    if (/^The instructions from .+ no longer apply\.$/.test(line))
        return { end: at + 1 };
    return undefined;
}
/**
 * Split a notice into the sections the host joined. Text of unknown shape can quote
 * anything (instruction files, agent prompts), so from there on nothing is parsed.
 */
function parseNotice(text) {
    const lines = text.split("\n");
    const sections = [];
    let at = 0;
    while (at < lines.length) {
        if (lines[at].trim() === "") {
            at++;
            continue;
        }
        const { end, ...meaning } = matchSection(lines, at) ?? {};
        const stop = end ?? lines.length;
        sections.push({ text: lines.slice(at, stop).join("\n").trimEnd(), ...(end === undefined ? {} : meaning) });
        at = stop;
    }
    return sections;
}
function noticeText(message) {
    const [part] = message.content;
    return message.role === "system" && message.content.length === 1 && part.type === "text" && typeof part.text === "string"
        ? part.text : undefined;
}
/** Indexes of notices whose neighbouring conversation messages are both hidden. */
function hiddenNoticeIndexes(messages, hidden) {
    const inside = [];
    let pending = [];
    let previousHidden = true;
    messages.forEach((message, index) => {
        if (!message || !Array.isArray(message.content))
            return;
        if (message.id && (message.role === "user" || message.role === "assistant")) {
            const isHidden = hidden.has(message.id);
            if (isHidden && previousHidden)
                inside.push(...pending);
            pending = [];
            previousHidden = isHidden;
        }
        else if (noticeText(message) !== undefined) {
            pending.push(index);
        }
    });
    return inside;
}
/**
 * Remaining text of every notice that lost outdated sections, by message index.
 * An empty text means the whole message is outdated.
 */
export function trimNotices(messages, hidden) {
    const trimmed = new Map();
    if (hidden.size === 0)
        return trimmed;
    const later = new Map();
    const isOutdated = ({ source, replaces, ids }) => {
        if (!source)
            return false;
        let seen = later.get(source);
        if (!seen)
            later.set(source, seen = { replaced: false, ids: new Set() });
        const { ids: named } = seen;
        if (seen.replaced || ids?.length && ids.every(id => named.has(id)))
            return true;
        if (replaces)
            seen.replaced = true;
        ids?.forEach(id => named.add(id));
        return false;
    };
    for (const index of hiddenNoticeIndexes(messages, hidden).reverse()) {
        const sections = parseNotice(noticeText(messages[index]));
        const kept = sections.reverse().filter(section => !isOutdated(section)).reverse();
        if (kept.length < sections.length)
            trimmed.set(index, kept.map(section => section.text).join("\n\n"));
    }
    return trimmed;
}
/** The plan with trimmed notices; untouched messages keep their identity. */
export function withTrimmedNotices(plan, trimmed) {
    if (trimmed.size === 0)
        return plan;
    return {
        ...plan,
        passthrough: plan.passthrough.flatMap(item => {
            const text = trimmed.get(item.index);
            if (text === undefined)
                return [item];
            if (text === "")
                return [];
            const { message } = item;
            return [{ index: item.index, message: plan.make({ ...message, content: [{ ...message.content[0], text }] }, message) }];
        }),
    };
}
//# sourceMappingURL=notices.js.map