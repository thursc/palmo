import { PalmoError } from "../../types.js";

const XML_ENTITY_RE = /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g;
export const TAG_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const ATTR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;

export function uiDumpError(message: string): PalmoError {
  return new PalmoError({ code: "UI_DUMP_FAILED", message, retryable: true });
}

export function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) {
    return raw;
  }

  return raw.replace(
    XML_ENTITY_RE,
    (match, hexDigits: string | undefined, decDigits: string | undefined, named: string | undefined) => {
      if (named !== undefined) {
        switch (named) {
          case "amp":
            return "&";
          case "lt":
            return "<";
          case "gt":
            return ">";
          case "quot":
            return '"';
          case "apos":
            return "'";
          default:
            return match;
        }
      }

      const codePoint =
        hexDigits !== undefined
          ? Number.parseInt(hexDigits, 16)
          : decDigits !== undefined
            ? Number.parseInt(decDigits, 10)
            : Number.NaN;

      if (
        !Number.isInteger(codePoint) ||
        codePoint < 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return match;
      }

      return String.fromCodePoint(codePoint);
    },
  );
}

function isXmlWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function skipWhitespace(xml: string, pos: number): number {
  let idx = pos;
  while (idx < xml.length && isXmlWhitespace(xml[idx])) {
    idx += 1;
  }
  return idx;
}

interface ParsedOpeningTag {
  readonly name: string;
  readonly attributes: Record<string, string>;
  readonly selfClosing: boolean;
  readonly nextIndex: number;
}

export function parseOpeningTag(xml: string, startIndex: number): ParsedOpeningTag {
  let i = startIndex + 1; // skip '<'
  const nameStart = i;
  while (i < xml.length) {
    const ch = xml[i];
    if (ch === undefined || isXmlWhitespace(ch) || ch === "/" || ch === ">") {
      break;
    }
    i += 1;
  }

  const name = xml.slice(nameStart, i);
  if (!TAG_NAME_RE.test(name)) {
    throw uiDumpError(`Malformed XML tag name near offset ${startIndex}.`);
  }

  const attributes: Record<string, string> = {};

  while (i < xml.length) {
    i = skipWhitespace(xml, i);
    const ch = xml[i];
    if (ch === undefined) {
      throw uiDumpError(`Unterminated XML tag <${name}>.`);
    }

    if (ch === ">") {
      return { name, attributes, selfClosing: false, nextIndex: i + 1 };
    }

    if (ch === "/") {
      if (xml[i + 1] !== ">") {
        throw uiDumpError(`Malformed self-closing XML tag <${name}> near offset ${i}.`);
      }
      return { name, attributes, selfClosing: true, nextIndex: i + 2 };
    }

    const attrStart = i;
    while (i < xml.length) {
      const c = xml[i];
      if (c === undefined || isXmlWhitespace(c) || c === "=" || c === "/" || c === ">") {
        break;
      }
      i += 1;
    }

    const attrName = xml.slice(attrStart, i);
    if (!ATTR_NAME_RE.test(attrName)) {
      throw uiDumpError(`Malformed XML attribute name "${attrName}" in <${name}>.`);
    }

    i = skipWhitespace(xml, i);
    if (xml[i] !== "=") {
      throw uiDumpError(`Expected "=" after attribute "${attrName}" in <${name}>.`);
    }
    i = skipWhitespace(xml, i + 1);

    const quote = xml[i];
    if (quote !== '"' && quote !== "'") {
      throw uiDumpError(`Expected quoted value for attribute "${attrName}" in <${name}>.`);
    }

    const valStart = i + 1;
    const valEnd = xml.indexOf(quote, valStart);
    if (valEnd === -1) {
      throw uiDumpError(`Unterminated value for attribute "${attrName}" in <${name}>.`);
    }

    attributes[attrName] = decodeXmlEntities(xml.slice(valStart, valEnd));
    i = valEnd + 1;
  }

  throw uiDumpError(`Unterminated XML tag <${name}>.`);
}
