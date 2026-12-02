/**
 * Which commands a Remote tool's `run` may send: AllowCommands and DenyCommands (policies), and
 * `commands:` / `denyCommands:` (on the tool's declaration).
 *
 *   policy LookAround : AllowCommands(Box, "systemctl status *", "journalctl -u app *", "df -h")
 *   tool Box : Remote("ops@host", commands: ["uptime", "ls *"], denyCommands: ["ls /etc/shadow"])
 *
 * A command is checked as the words it is made of, not as text, so `systemctl status x; rm -rf /`
 * can't hide behind an allowed prefix:
 *
 *   1. The text is read as ONE simple command: words separated by blanks, with '...', "..." and \c
 *      quoting. Anything the shell would treat as more than a word (`;` `&` `|` `<` `>` `(` `)`
 *      `$` backticks, globs, braces, `~`, a leading `#`, a newline, a `NAME=value` first word) is
 *      refused, never guessed at.
 *   2. The words are matched against the patterns.
 *   3. What is sent is NOT the text that came in: it is the checked words, each in single quotes
 *      (`quoteArgv`). So what runs is exactly the argv that was checked, whatever the text looked
 *      like. Words with a ' or a backslash or a ! are refused, because fish, csh and tcsh read
 *      those inside single quotes differently from sh, and the guarantee would then not hold.
 *
 * A pattern is words, too:
 *   systemctl status *     `*` (last, on its own) matches any further words, none included
 *   df -h                  with no `*`, the command must be exactly these words
 *   ls ?                   `?` (on its own) matches exactly one word
 *   head -n 're:\d+' ?     `re:` then a regular expression (quote it) matches one word whole,
 *                          on the same engine as Match and DenyArgs (safe-regex.ts)
 * The first word must be a literal program name. A DenyCommands pattern matches as a prefix: its
 * words, then anything (so DenyCommands("rm") refuses `rm -rf /` too).
 *
 * This file is read by `halo plan` and the playground: it must not import node:* modules.
 */

import { safeRegex, type SafeRegex } from "./safe-regex.js";

export type CommandRule = "AllowCommands" | "DenyCommands";

/** A command a rule doesn't allow, or can't read. `rule` is the rule that said so; `by` names whose it is. */
export class CommandRefusal extends Error {
  constructor(message: string, readonly rule: CommandRule, readonly by: string) {
    super(message);
    this.name = "CommandRefusal";
  }
}

/** A pattern that isn't a command pattern. */
export class CommandPatternError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandPatternError";
  }
}

const MAX_COMMAND = 16_384;
const MAX_WORDS = 512;

interface Token {
  text: string;
  /** No quote or backslash went into it: only a bare word can be a wildcard in a pattern. */
  plain: boolean;
}

const WHY: Record<string, string> = {
  ";": "`;` chains another command",
  "&": "`&` chains or backgrounds a command",
  "|": "`|` pipes into another command",
  "<": "`<` redirects input",
  ">": "`>` redirects output",
  "(": "`(` starts a subshell or a substitution",
  ")": "`)` ends a subshell or a substitution",
  $: "`$` expands a variable or runs a command",
  "`": "a backtick runs a command",
  "{": "`{` is a group or a brace expansion",
  "}": "`}` is a group or a brace expansion",
  "~": "`~` expands to a home folder",
  "*": "`*` is a glob (quote it to mean the character)",
  "?": "`?` is a glob (quote it to mean the character)",
  "[": "`[` is a glob (quote it to mean the character)",
  "]": "`]` is a glob (quote it to mean the character)",
};

/**
 * Read `src` as words. In `pattern` mode a bare `*` or `?` is a word of its own (a wildcard),
 * and the check for those is left to the caller; elsewhere an unquoted glob is refused.
 */
function tokenize(src: string, pattern: boolean): { ok: true; words: Token[] } | { ok: false; reason: string } {
  if (src.length > MAX_COMMAND) return { ok: false, reason: `longer than ${MAX_COMMAND} characters` };
  const words: Token[] = [];
  let cur = "";
  let started = false;
  let plain = true;
  const end = () => {
    if (!started) return;
    words.push({ text: cur, plain });
    cur = "";
    started = false;
    plain = true;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    const code = c.charCodeAt(0);
    if (c === "\n" || c === "\r") return { ok: false, reason: "it has a newline, which would start another command" };
    if ((code < 0x20 && c !== "\t") || code === 0x7f) return { ok: false, reason: "it has a control character" };
    if (c === " " || c === "\t") {
      end();
      continue;
    }
    const atStart = !started;
    started = true;
    if (c === "'") {
      const close = src.indexOf("'", i + 1);
      if (close < 0) return { ok: false, reason: "a ' is never closed" };
      const body = src.slice(i + 1, close);
      // A newline or control character inside quotes would be caught by the check above one word later; do it here.
      for (const ch of body) {
        const k = ch.charCodeAt(0);
        if (ch === "\n" || ch === "\r" || (k < 0x20 && ch !== "\t") || k === 0x7f) return { ok: false, reason: "it has a newline or control character" };
      }
      cur += body;
      plain = false;
      i = close;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < src.length && src[j] !== '"'; j++) {
        const ch = src[j]!;
        if (ch === "$" || ch === "`" || ch === "\\") return { ok: false, reason: `${ch === "\\" ? "a backslash inside \"...\" has shell meaning; use '...'" : WHY[ch]! + " inside \"...\"; use '...'"}` };
        const k = ch.charCodeAt(0);
        if (ch === "\n" || ch === "\r" || (k < 0x20 && ch !== "\t") || k === 0x7f) return { ok: false, reason: "it has a newline or control character" };
      }
      if (j >= src.length) return { ok: false, reason: 'a " is never closed' };
      cur += src.slice(i + 1, j);
      plain = false;
      i = j;
    } else if (c === "\\") {
      const next = src[i + 1];
      if (next === undefined) return { ok: false, reason: "it ends with a backslash" };
      if (next === "\n" || next === "\r") return { ok: false, reason: "it has a backslash before a newline" };
      cur += next;
      plain = false;
      i++;
    } else if (WHY[c] !== undefined) {
      // A wildcard in a pattern is a whole bare word: `*` or `?` on its own.
      const alone = pattern && (c === "*" || c === "?") && (i === 0 || src[i - 1] === " " || src[i - 1] === "\t") && (i + 1 === src.length || src[i + 1] === " " || src[i + 1] === "\t");
      if (!alone) return { ok: false, reason: WHY[c]! };
      cur += c;
    } else if (c === "#" && atStart) {
      return { ok: false, reason: "a `#` at the start of a word starts a comment" };
    } else cur += c;
  }
  end();
  return { ok: true, words };
}

/** A command's words, or why it isn't one simple command. */
export function parseCommand(text: string): { ok: true; words: string[] } | { ok: false; reason: string } {
  const t = tokenize(text, false);
  if (!t.ok) return t;
  if (!t.words.length) return { ok: false, reason: "it is empty" };
  if (t.words.length > MAX_WORDS) return { ok: false, reason: `it has more than ${MAX_WORDS} words` };
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t.words[0]!.text)) return { ok: false, reason: "it starts with NAME=value, which sets a variable for the command (pass the program first; use env: only where the tool allows it)" };
  return { ok: true, words: t.words.map((w) => w.text) };
}

/**
 * Whether a word reads the same in every login shell once it is in single quotes. fish reads \' and
 * \\ inside them, csh and tcsh expand `!`: a word with any of those could run as something other
 * than the words that were checked.
 */
export function quotesTheSameEverywhere(word: string): boolean {
  return !/['\\!]/.test(word);
}

/**
 * With command rules in force, `env:` is refused: LD_PRELOAD, PATH or BASH_ENV would change what an
 * allowed program does. Returns why, or undefined for no environment.
 */
export function envProblem(env: unknown): string | undefined {
  if (env === undefined || env === null) return undefined;
  if (typeof env === "object" && !Array.isArray(env) && !Object.keys(env).length) return undefined;
  return "env: can't be set on a tool with command rules (an environment variable such as PATH or LD_PRELOAD changes what an allowed command runs)";
}

/** With command rules in force, `cwd:` must read the same in every login shell (see quotesTheSameEverywhere). Returns why not, or undefined. */
export function cwdProblem(cwd: unknown): string | undefined {
  if (cwd === undefined || cwd === null || cwd === "") return undefined;
  if (typeof cwd !== "string") return "cwd: must be a folder name";
  if (/[\n\r\0]/.test(cwd) || !quotesTheSameEverywhere(cwd)) return "cwd: has a newline, ', a backslash or a !, which some login shells (fish, csh) read differently inside quotes";
  return undefined;
}

/** The words as one command line, each in single quotes. */
export function quoteArgv(argv: string[]): string {
  return argv.map((w) => `'${w}'`).join(" ");
}

type PatternWord = { kind: "lit"; text: string } | { kind: "any" } | { kind: "re"; source: string; re: SafeRegex };

export interface CommandPattern {
  source: string;
  words: PatternWord[];
  /** Ends in `*`: any further words match too. */
  rest: boolean;
}

const patterns = new Map<string, CommandPattern>();

/** Read a pattern; throws CommandPatternError for one that isn't. */
export function parsePattern(source: string): CommandPattern {
  const known = patterns.get(source);
  if (known) return known;
  const t = tokenize(source, true);
  if (!t.ok) throw new CommandPatternError(`pattern ${JSON.stringify(source)}: ${t.reason}`);
  if (!t.words.length) throw new CommandPatternError(`pattern ${JSON.stringify(source)} is empty`);
  const words: PatternWord[] = [];
  let rest = false;
  t.words.forEach((w, i) => {
    if (rest) throw new CommandPatternError(`pattern ${JSON.stringify(source)}: \`*\` matches the rest, so nothing can follow it`);
    if (w.plain && w.text === "*") {
      if (i === 0) throw new CommandPatternError(`pattern ${JSON.stringify(source)}: the first word must be a program name, not a wildcard`);
      rest = true;
    } else if (w.plain && w.text === "?") {
      if (i === 0) throw new CommandPatternError(`pattern ${JSON.stringify(source)}: the first word must be a program name, not a wildcard`);
      words.push({ kind: "any" });
    } else if (w.text.startsWith("re:")) {
      if (i === 0) throw new CommandPatternError(`pattern ${JSON.stringify(source)}: the first word must be a program name, not a regular expression`);
      const body = w.text.slice(3);
      try {
        words.push({ kind: "re", source: body, re: safeRegex(body, { whole: true }) });
      } catch (e) {
        throw new CommandPatternError(`pattern ${JSON.stringify(source)}: re:${body} is not a valid regular expression (${(e as Error).message})`);
      }
    } else words.push({ kind: "lit", text: w.text });
  });
  if (words.length > MAX_WORDS) throw new CommandPatternError(`pattern ${JSON.stringify(source)} has more than ${MAX_WORDS} words`);
  const out = { source, words, rest };
  if (patterns.size > 1000) patterns.clear();
  patterns.set(source, out);
  return out;
}

/**
 * Whether a command's words match a pattern: true, false, or undefined when a regular expression
 * in it couldn't be decided in time. `prefix`: the pattern's words may be followed by anything.
 */
export function matchPattern(argv: string[], p: CommandPattern, prefix = false): boolean | undefined {
  const n = p.words.length;
  if (p.rest || prefix ? argv.length < n : argv.length !== n) return false;
  let undecided = false;
  for (let i = 0; i < n; i++) {
    const w = p.words[i]!;
    if (w.kind === "lit") {
      if (w.text !== argv[i]) return false;
    } else if (w.kind === "re") {
      const r = w.re.test(argv[i]!);
      if (r === undefined) undecided = true;
      else if (!r) return false;
    }
  }
  return undecided ? undefined : true;
}

/** What one rule says about run: patterns to be one of, patterns to be none of. `by` is whose rule it is (for a message). */
export interface CommandLimit {
  by: string;
  allow?: string[];
  deny?: string[];
}

export interface CheckedCommand {
  argv: string[];
  /** What to send: the checked words, quoted. */
  command: string;
}

/**
 * Check a command against every limit and return what to send. Throws CommandRefusal for a command
 * that isn't one simple command, that no allow pattern covers, or that a deny pattern matches (or
 * could not be checked against). With no limits there is nothing to check: use `limits.length`.
 */
export function checkCommand(text: string, limits: CommandLimit[]): CheckedCommand {
  const first = limits[0];
  if (!first) throw new Error("checkCommand needs at least one limit");
  const kind = (l: CommandLimit): CommandRule => (l.allow ? "AllowCommands" : "DenyCommands");
  const parsed = parseCommand(text);
  if (!parsed.ok) {
    throw new CommandRefusal(`the command is refused: it must be one simple command, and ${parsed.reason}`, kind(first), first.by);
  }
  const argv = parsed.words;
  for (const w of argv) {
    if (!quotesTheSameEverywhere(w)) {
      throw new CommandRefusal(`the command is refused: the word ${JSON.stringify(w.length > 40 ? `${w.slice(0, 40)}…` : w)} has a ', a backslash or a !, which some login shells (fish, csh) read differently inside quotes, so it couldn't be sent exactly as checked`, kind(first), first.by);
    }
  }
  for (const l of limits) {
    if (l.allow) {
      let hit = false;
      let undecided = false;
      for (const src of l.allow) {
        let m: boolean | undefined;
        try {
          m = matchPattern(argv, parsePattern(src));
        } catch (e) {
          throw new CommandRefusal(`${l.by}: AllowCommands has a pattern that can't be read, so no command is allowed: ${(e as Error).message}`, "AllowCommands", l.by);
        }
        if (m) {
          hit = true;
          break;
        }
        if (m === undefined) undecided = true;
      }
      if (!hit) {
        throw new CommandRefusal(
          `${l.by} doesn't allow \`${argv.join(" ").slice(0, 120)}\`${undecided ? " (a pattern could not be checked in time)" : ""}; it allows: ${l.allow.join(", ") || "no commands"}`,
          "AllowCommands",
          l.by,
        );
      }
    }
    for (const src of l.deny ?? []) {
      let m: boolean | undefined;
      try {
        m = matchPattern(argv, parsePattern(src), true);
      } catch (e) {
        throw new CommandRefusal(`${l.by}: DenyCommands has a pattern that can't be read, so no command is allowed: ${(e as Error).message}`, "DenyCommands", l.by);
      }
      if (m !== false) {
        throw new CommandRefusal(
          m ? `${l.by} denies \`${src}\`` : `${l.by} denies \`${src}\`, and the command could not be checked against it in time`,
          "DenyCommands",
          l.by,
        );
      }
    }
  }
  return { argv, command: quoteArgv(argv) };
}

/** Check a pattern when a rule is written, for `halo validate`: undefined when it is fine. */
export function patternProblem(source: string): string | undefined {
  try {
    parsePattern(source);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

/**
 * Programs that run other programs from their arguments. An allow pattern that lets one of them
 * take more words (`find *`, `env *`, `git *`) allows whatever those words say to run.
 */
export const RUNS_OTHER_PROGRAMS = [
  "sh", "bash", "zsh", "dash", "ksh", "ash", "fish", "csh", "tcsh", "env", "xargs", "nice", "nohup", "timeout", "time", "watch", "strace", "ltrace", "sudo", "doas", "su", "setsid", "chroot",
  "find", "less", "more", "man", "vi", "vim", "nano", "emacs", "ed", "awk", "gawk", "mawk", "sed", "perl", "python", "python3", "ruby", "node", "bun", "deno", "php", "lua", "tclsh",
  "tar", "zip", "unzip", "rsync", "scp", "sftp", "ssh", "git", "make", "docker", "podman", "kubectl", "ansible", "gdb", "ftp", "mysql", "psql", "sqlite3", "nmap", "tee", "dd", "curl", "wget", "systemd-run", "script", "screen", "tmux", "busybox", "exec", "eval", "command", "builtin", "source", ".",
] as const;

const WRAPPERS = new Set(["sudo", "doas", "env", "nice", "nohup", "timeout", "time"]);

/**
 * Why an allow pattern may let more through than it looks like, or undefined: its program runs
 * other programs and the pattern lets it take more words. (`sudo` is looked through: the word
 * after it is the program.)
 */
export function patternWarning(source: string): string | undefined {
  let p: CommandPattern;
  try {
    p = parsePattern(source);
  } catch {
    return undefined;
  }
  // A fixed command (`find / -name core`) says what runs; `find *` or `sudo *` leaves it to the arguments.
  if (!(p.rest || p.words.some((w) => w.kind !== "lit"))) return undefined;
  let risky: string | undefined;
  for (const w of p.words) {
    if (w.kind !== "lit") break;
    const name = w.text.split("/").pop()!;
    // A wrapper is the risk itself unless a program follows it.
    if (!WRAPPERS.has(name)) {
      risky = (RUNS_OTHER_PROGRAMS as readonly string[]).includes(name) ? name : undefined;
      break;
    }
    risky = name;
  }
  if (!risky) return undefined;
  return `\`${risky}\` runs other programs from its arguments, so "${source}" allows whatever those arguments name`;
}
