const UNQUOTED_SHELL_METACHAR_RE = /[;|&><()`$*?[\]{}]/;

function isAsciiControlChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code <= 0x1f || code === 0x7f;
}

interface ScanFailure {
  readonly ok: false;
  readonly reason: string;
}

interface WordSegment {
  readonly ok: true;
  readonly text: string;
  readonly end: number;
}

function readDoubleQuoted(input: string, openIndex: number): WordSegment | ScanFailure {
  let text = "";
  let escaping = false;

  for (let i = openIndex + 1; i < input.length; i += 1) {
    const ch = input.charAt(i);
    if (escaping) {
      if (isAsciiControlChar(ch)) {
        return { ok: false, reason: "invalid backslash escape in double quotes" };
      }
      text += ch === '"' || ch === "\\" || ch === "$" || ch === "`" ? ch : `\\${ch}`;
      escaping = false;
      continue;
    }
    if (ch === '"') {
      return { ok: true, text, end: i + 1 };
    }
    if (ch === "\\") {
      escaping = true;
      continue;
    }
    if (ch === "$" || ch === "`") {
      return { ok: false, reason: "shell expansion or substitution in double quotes" };
    }
    if (isAsciiControlChar(ch)) {
      return { ok: false, reason: "control character in double quotes" };
    }
    text += ch;
  }

  return {
    ok: false,
    reason: escaping ? "invalid backslash escape in double quotes" : "unterminated double quote",
  };
}

function readWordSegment(
  input: string,
  start: number,
  inWord: boolean,
): WordSegment | ScanFailure {
  const ch = input.charAt(start);

  if (ch === "'") {
    const close = input.indexOf("'", start + 1);
    if (close === -1) {
      return { ok: false, reason: "unterminated single quote" };
    }
    return { ok: true, text: input.slice(start + 1, close), end: close + 1 };
  }

  if (ch === '"') {
    return readDoubleQuoted(input, start);
  }

  if (ch === "\\") {
    const next = input[start + 1];
    if (next === undefined || isAsciiControlChar(next)) {
      return { ok: false, reason: "invalid backslash escape" };
    }
    return { ok: true, text: next, end: start + 2 };
  }

  if (UNQUOTED_SHELL_METACHAR_RE.test(ch) || (!inWord && ch === "#") || isAsciiControlChar(ch)) {
    return { ok: false, reason: `disallowed shell syntax "${ch}"` };
  }

  return { ok: true, text: ch, end: start + 1 };
}

export function scanSimpleShellArgv(
  input: string,
): { readonly ok: true; readonly argv: readonly string[] } | ScanFailure {
  if (/[\0\r\n]/.test(input)) {
    return { ok: false, reason: "control or newline characters in shell command" };
  }

  const argv: string[] = [];
  let word: string | null = null;
  let position = 0;

  while (position < input.length) {
    const ch = input.charAt(position);
    if (ch === " " || ch === "\t") {
      if (word !== null) {
        argv.push(word);
        word = null;
      }
      position += 1;
      continue;
    }

    const segment = readWordSegment(input, position, word !== null);
    if (!segment.ok) {
      return segment;
    }
    word = (word ?? "") + segment.text;
    position = segment.end;
  }

  if (word !== null) {
    argv.push(word);
  }
  return { ok: true, argv };
}
