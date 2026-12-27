import { computeUiStateHash } from "./hash.js";
import { validateMaxNodes } from "./options.js";
import { loadingTrees } from "./readiness.js";
import type { ParsedUiHierarchy, UiElement } from "./types.js";
import { isLoadingUiNode, isUsefulUiNode, readUiNode } from "./xml-nodes.js";
import { parseOpeningTag, TAG_NAME_RE, uiDumpError } from "./xml-tags.js";

export interface ParseUiHierarchyOptions {
  readonly maxNodes?: number;
}

/** Order matters: `<!` is a prefix of the comment and CDATA openers. */
const SKIPPED_MARKUP = [
  { open: "<!--", close: "-->", label: "XML comment" },
  { open: "<?", close: "?>", label: "XML processing instruction" },
  { open: "<![CDATA[", close: "]]>", label: "CDATA section" },
  { open: "<!", close: ">", label: "XML declaration" },
] as const;

/** Index just past the comment, instruction, CDATA or declaration at `start`; `null` for a tag. */
function skipNonElementMarkup(xml: string, start: number): number | null {
  const markup = SKIPPED_MARKUP.find(({ open }) => xml.startsWith(open, start));
  if (markup === undefined) {
    return null;
  }
  const end = xml.indexOf(markup.close, start + markup.open.length);
  if (end === -1) {
    throw uiDumpError(`Unterminated ${markup.label} in uiautomator dump.`);
  }
  return end + markup.close.length;
}

/** Validate the closing tag at `start` against the innermost open tag, which it pops. */
function closeTag(
  xml: string,
  start: number,
  openTags: string[],
): { readonly name: string; readonly nextIndex: number } {
  const end = xml.indexOf(">", start + 2);
  if (end === -1) {
    throw uiDumpError("Unterminated XML closing tag in uiautomator dump.");
  }
  const name = xml.slice(start + 2, end).trim();
  if (!TAG_NAME_RE.test(name)) {
    throw uiDumpError(`Malformed XML closing tag "</${name}>" in uiautomator dump.`);
  }
  const expected = openTags.pop();
  if (expected !== name) {
    const expectation = expected !== undefined ? `"</${expected}>"` : "no open tag";
    throw uiDumpError(`Mismatched XML closing tag "</${name}>" (expected ${expectation}).`);
  }
  return { name, nextIndex: end + 1 };
}

function parseRotation(raw: string | undefined): number | null {
  const trimmed = raw?.trim();
  return trimmed !== undefined && /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : null;
}

/** Collects useful nodes in document order, up to `maxNodes`. */
class UiElementCollector {
  readonly elements: UiElement[] = [];
  totalNodes = 0;
  truncated = false;
  readonly #maxNodes: number;

  constructor(maxNodes: number) {
    this.#maxNodes = maxNodes;
  }

  add(attributes: Readonly<Record<string, string>>): void {
    this.totalNodes += 1;
    const node = readUiNode(attributes);
    if (node === null) {
      return;
    }
    if (!isUsefulUiNode(node)) {
      if (isLoadingUiNode(node, attributes.class ?? "")) loadingTrees.add(this.elements);
      return;
    }
    if (this.elements.length >= this.#maxNodes) {
      this.truncated = true;
      return;
    }
    this.elements.push({ ref: `e${this.elements.length + 1}`, ...node });
  }
}

export function parseUiHierarchyXml(
  xml: string,
  options: ParseUiHierarchyOptions = {},
): ParsedUiHierarchy {
  const collector = new UiElementCollector(validateMaxNodes(options.maxNodes));
  const openTags: string[] = [];
  let hierarchy: "pending" | "open" | "closed" = "pending";
  let rotation: number | null = null;

  let i = xml.indexOf("<");
  while (i !== -1) {
    const afterMarkup = skipNonElementMarkup(xml, i);
    if (afterMarkup !== null) {
      i = xml.indexOf("<", afterMarkup);
      continue;
    }

    if (xml.startsWith("</", i)) {
      const closed = closeTag(xml, i, openTags);
      if (closed.name === "hierarchy") {
        hierarchy = "closed";
      }
      i = xml.indexOf("<", closed.nextIndex);
      continue;
    }

    const tag = parseOpeningTag(xml, i);
    if (tag.name === "hierarchy") {
      if (hierarchy !== "pending" || openTags.length > 0) {
        throw uiDumpError(
          "Unexpected duplicate or nested <hierarchy> element in uiautomator dump.",
        );
      }
      rotation = parseRotation(tag.attributes.rotation);
      hierarchy = tag.selfClosing ? "closed" : "open";
    } else if (hierarchy !== "open") {
      throw uiDumpError(`Unexpected XML element <${tag.name}> outside <hierarchy>.`);
    }

    if (!tag.selfClosing) {
      openTags.push(tag.name);
    }
    if (tag.name === "node") {
      collector.add(tag.attributes);
    }
    i = xml.indexOf("<", tag.nextIndex);
  }

  if (hierarchy !== "closed" || openTags.length > 0) {
    throw uiDumpError("Invalid or incomplete uiautomator XML hierarchy.");
  }

  const { elements, totalNodes, truncated } = collector;
  return {
    rotation,
    totalNodes,
    elementCount: elements.length,
    truncated,
    elements,
    stateHash: computeUiStateHash(elements),
  };
}
