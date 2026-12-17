/**
 * Answers, for every address a route can have and not for one example, whether a pattern matches it.
 * A pattern is kept as a set of texts. Reading one character of a set gives the set of what may follow,
 * so a set is empty when no text of it can ever end. Sets can be joined, crossed and reversed, which is
 * what `(?!api|_next)` needs.
 */
interface Texts {
  id: number;
  kind: "nothing" | "end" | "character" | "then" | "either" | "both" | "not" | "repeat";
  /** Whether the empty text is one of them. */
  ends: boolean;
  characters: bigint;
  parts: Texts[];
}

type Piece =
  | { kind: "character"; characters: bigint }
  | { kind: "sequence" | "choice"; parts: Piece[] }
  | { kind: "repeat"; part: Piece; least: number; most: number }
  | { kind: "ahead"; part: Piece; isNegative: boolean }
  | { kind: "end" };

const bit = (code: number) => 1n << BigInt(code);
/** What a path can hold: visible ASCII, without what starts a query or a fragment. Other characters travel encoded. */
const EVERY = Array.from({ length: 0x7e - 0x21 + 1 }, (_, index) => 0x21 + index).filter((code) => code !== 0x23 && code !== 0x3f).reduce((all, code) => all | bit(code), 0n);
const range = (from: number, to: number) => {
  let all = 0n;
  for (let code = Math.max(from, 0x21); code <= Math.min(to, 0x7e); code++) all |= bit(code);
  return all & EVERY;
};
const DIGITS = range(0x30, 0x39);
const WORD = DIGITS | range(0x41, 0x5a) | range(0x61, 0x7a) | bit(0x5f);
const SLASH = bit(0x2f);
/** Beyond this, the question is left open instead of holding up the scan. */
const MOST_SETS = 5000;

/** Reads a regular expression. Null when it uses something rare, such as a look behind. */
function readExpression(source: string, ignoreCase: boolean): Piece | null {
  let index = 0;
  const fail = (): never => {
    throw new SyntaxError("not supported");
  };
  const folded = (characters: bigint) => {
    if (!ignoreCase) return characters;
    let all = characters;
    for (let code = 0x41; code <= 0x5a; code++) if (characters & (bit(code) | bit(code + 32))) all |= bit(code) | bit(code + 32);
    return all;
  };
  const escaped = (): bigint => {
    const character = source[index++] ?? fail();
    if (character === "d") return DIGITS;
    if (character === "D") return EVERY & ~DIGITS;
    if (character === "w") return WORD;
    if (character === "W") return EVERY & ~WORD;
    if (character === "s") return 0n;
    if (character === "S") return EVERY;
    return /[A-Za-z0-9]/.test(character) ? fail() : bit(character.charCodeAt(0)) & EVERY;
  };
  const list = (): bigint => {
    const isReversed = source[index] === "^";
    if (isReversed) index++;
    let all = 0n;
    while (source[index] !== "]") {
      if (index >= source.length) fail();
      if (source[index] === "\\") {
        index++;
        all |= escaped();
        continue;
      }
      const from = source.charCodeAt(index++);
      if (source[index] === "-" && source[index + 1] !== "]" && index + 1 < source.length) {
        index++;
        if (source[index] === "\\") fail();
        all |= range(from, source.charCodeAt(index++));
      } else if (from < 0x7f) all |= bit(from) & EVERY;
    }
    index++;
    all = folded(all);
    return isReversed ? EVERY & ~all : all;
  };
  const choice = (): Piece => {
    const parts = [sequence()];
    while (source[index] === "|") {
      index++;
      parts.push(sequence());
    }
    return parts.length === 1 ? (parts[0] as Piece) : { kind: "choice", parts };
  };
  const sequence = (): Piece => {
    const parts: Piece[] = [];
    while (index < source.length && source[index] !== "|" && source[index] !== ")") {
      const character = source[index++] as string;
      let part: Piece;
      if (character === "(") {
        const opening = source.slice(index).match(/^\?(:|=|!)/);
        if (source[index] === "?" && !opening) fail();
        if (opening) index += 2;
        const inside = choice();
        if (source[index++] !== ")") fail();
        part = opening && opening[1] !== ":" ? { kind: "ahead", part: inside, isNegative: opening[1] === "!" } : inside;
      } else if (character === "[") part = { kind: "character", characters: list() };
      else if (character === ".") part = { kind: "character", characters: EVERY };
      else if (character === "\\") part = { kind: "character", characters: folded(escaped()) };
      else if (character === "$") part = { kind: "end" };
      else if (character === "^") {
        // Only at the very start, where it changes nothing.
        if (index !== 1) fail();
        continue;
      } else part = { kind: "character", characters: folded(character.charCodeAt(0) < 0x7f ? bit(character.charCodeAt(0)) & EVERY : fail()) };

      const times = source.slice(index).match(/^(?:([*+?])|\{(\d+)(,?)(\d*)\})\??/);
      if (times) {
        index += times[0].length;
        const least = times[1] ? (times[1] === "+" ? 1 : 0) : Number(times[2]);
        const most = times[1] ? (times[1] === "?" ? 1 : Infinity) : times[4] ? Number(times[4]) : times[3] ? Infinity : least;
        if (least > 30 || (most !== Infinity && most > 30)) fail();
        part = { kind: "repeat", part, least, most };
      }
      parts.push(part);
    }
    return { kind: "sequence", parts };
  };
  try {
    const whole = choice();
    return index === source.length ? whole : null;
  } catch {
    return null;
  }
}

const isPlain = (piece: Piece): boolean => (piece.kind === "character" ? true : piece.kind === "repeat" ? isPlain(piece.part) : piece.kind === "sequence" || piece.kind === "choice" ? piece.parts.every(isPlain) : false);

export class Addresses {
  private readonly known = new Map<string, Texts>();
  private readonly followed = new Map<Texts, Map<bigint, Texts>>();
  private readonly nothing = this.make("nothing", false);
  private readonly end = this.make("end", true);
  private readonly everything = this.not(this.nothing);

  private make(kind: Texts["kind"], ends: boolean, parts: Texts[] = [], characters = 0n): Texts {
    const key = `${kind}:${characters}:${parts.map((part) => part.id).join()}`;
    let texts = this.known.get(key);
    if (!texts) this.known.set(key, (texts = { id: this.known.size, kind, ends, characters, parts }));
    return texts;
  }
  private character(characters: bigint): Texts {
    return characters === 0n ? this.nothing : this.make("character", false, [], characters);
  }
  private then(first: Texts, second: Texts): Texts {
    if (first === this.nothing || second === this.nothing) return this.nothing;
    if (first === this.end) return second;
    if (second === this.end) return first;
    if (first.kind === "then") return this.then(first.parts[0] as Texts, this.then(first.parts[1] as Texts, second));
    return this.make("then", first.ends && second.ends, [first, second]);
  }
  /** `either` is empty without parts, and `both` holds everything. */
  private group(kind: "either" | "both", parts: Texts[]): Texts {
    const [neutral, absorbing] = kind === "either" ? [this.nothing, this.everything] : [this.everything, this.nothing];
    const all = [...new Set(parts.flatMap((part) => (part.kind === kind ? part.parts : [part])))].filter((part) => part !== neutral).sort((a, b) => a.id - b.id);
    if (all.includes(absorbing)) return absorbing;
    if (all.length < 2) return all[0] ?? neutral;
    return this.make(kind, kind === "either" ? all.some((part) => part.ends) : all.every((part) => part.ends), all);
  }
  private not(texts: Texts): Texts {
    return texts.kind === "not" ? (texts.parts[0] as Texts) : this.make("not", !texts.ends, [texts]);
  }
  private repeat(texts: Texts): Texts {
    return texts === this.nothing || texts === this.end ? this.end : texts.kind === "repeat" ? texts : this.make("repeat", true, [texts]);
  }

  /** The texts of a piece, each followed by one of `rest`. */
  private build(piece: Piece, rest: Texts): Texts | null {
    switch (piece.kind) {
      case "character":
        return this.then(this.character(piece.characters), rest);
      case "end":
        return this.group("both", [rest, this.end]);
      case "sequence":
        return piece.parts.reduceRight<Texts | null>((after, part) => after && this.build(part, after), rest);
      case "choice": {
        const parts = piece.parts.map((part) => this.build(part, rest));
        return parts.every((part) => part !== null) ? this.group("either", parts) : null;
      }
      case "ahead": {
        const ahead = this.build(piece.part, this.everything);
        return ahead && this.group("both", [piece.isNegative ? this.not(ahead) : ahead, rest]);
      }
      case "repeat": {
        if (piece.most === Infinity) {
          const one = isPlain(piece.part) ? this.build(piece.part, this.end) : null;
          if (!one) return null;
          let all = this.then(this.repeat(one), rest);
          for (let time = 0; time < piece.least; time++) all = this.then(one, all);
          return all;
        }
        let all: Texts | null = rest;
        for (let time = piece.most; time > 0 && all; time--) {
          const more: Texts | null = this.build(piece.part, all);
          all = more && (time > piece.least ? this.group("either", [more, rest]) : more);
        }
        return all;
      }
    }
  }

  /** The texts that `expression.test()` accepts. Null when the expression cannot be read. */
  expression(expression: RegExp): Texts | null {
    const piece = readExpression(expression.source, expression.flags.includes("i"));
    const texts = piece && this.build(piece, this.everything);
    return texts && (expression.source.startsWith("^") ? texts : this.then(this.everything, texts));
  }
  /** The addresses of a route, one entry per segment: its text, `one` for `[id]`, `some` for `[...id]`, `any` for `[[...id]]`. */
  route(segments: (string | { holds: "one" | "some" | "any" })[]): Texts {
    const slash = this.character(SLASH);
    const free = this.character(EVERY & ~SLASH);
    const one = this.then(slash, this.then(free, this.repeat(free)));
    const all = segments.reduceRight<Texts>((after, segment) => {
      if (typeof segment === "string") return this.then(slash, this.then(this.text(segment), after));
      return this.then(segment.holds === "one" ? one : segment.holds === "some" ? this.then(one, this.repeat(one)) : this.repeat(one), after);
    }, this.end);
    // Without any segment, the address is `/`.
    return all.ends ? this.group("either", [this.group("both", [all, this.not(this.end)]), slash]) : all;
  }
  private text(written: string): Texts {
    return [...encodeURI(written)].reduceRight<Texts>((after, character) => this.then(this.character(bit(character.charCodeAt(0)) & EVERY), after), this.end);
  }
  without(texts: Texts, others: Texts[]): Texts {
    return this.group("both", [texts, ...others.map((other) => this.not(other))]);
  }
  /** Whether each, some or none of the texts are in one of the others. Null when it would take too long to tell. */
  share(texts: Texts, others: Texts[]): "all" | "some" | "none" | null {
    const among = this.group("either", others);
    const isInside = this.isEmpty(this.group("both", [texts, this.not(among)]));
    const isOutside = this.isEmpty(this.group("both", [texts, among]));
    if (isOutside) return "none";
    if (isInside) return "all";
    return isInside === null || isOutside === null ? null : "some";
  }

  /** Whether two ways to choose among some texts choose the same. Null when it would take too long to tell. */
  isSame(texts: Texts, a: { among: Texts[]; except: Texts[] }, b: { among: Texts[]; except: Texts[] }): boolean | null {
    const [first, second] = [a, b].map(({ among, except }) => this.without(this.group("both", [texts, this.group("either", among)]), except)) as [Texts, Texts];
    const answers = [this.isEmpty(this.without(first, [second])), this.isEmpty(this.without(second, [first]))];
    return answers.includes(false) ? false : answers.includes(null) ? null : true;
  }

  private isEmpty(texts: Texts): boolean | null {
    // Characters that no part of the pattern tells apart lead to the same place, so one of each kind is enough.
    const lists = new Set<bigint>();
    const visited = new Set<Texts>();
    const look = (item: Texts) => {
      if (visited.has(item)) return;
      visited.add(item);
      if (item.kind === "character") lists.add(item.characters);
      item.parts.forEach(look);
    };
    look(texts);
    let kinds = [EVERY];
    for (const list of lists) kinds = kinds.flatMap((kind) => [kind & list, kind & ~list]).filter((kind) => kind !== 0n);
    const samples = kinds.map((kind) => kind & -kind);

    const seen = new Set([texts]);
    for (const current of seen) {
      if (current.ends) return false;
      if (seen.size > MOST_SETS) return null;
      for (const sample of samples) {
        const next = this.after(current, sample);
        if (next !== this.nothing) seen.add(next);
      }
    }
    return true;
  }
  /** What can follow one character. */
  private after(texts: Texts, character: bigint): Texts {
    let byCharacter = this.followed.get(texts);
    if (!byCharacter) this.followed.set(texts, (byCharacter = new Map()));
    const found = byCharacter.get(character);
    if (found) return found;
    const [first, second] = texts.parts as [Texts, Texts];
    let next: Texts;
    if (texts.kind === "character") next = texts.characters & character ? this.end : this.nothing;
    else if (texts.kind === "then") next = this.group("either", [this.then(this.after(first, character), second), ...(first.ends ? [this.after(second, character)] : [])]);
    else if (texts.kind === "either" || texts.kind === "both") next = this.group(texts.kind, texts.parts.map((part) => this.after(part, character)));
    else if (texts.kind === "not") next = this.not(this.after(first, character));
    else if (texts.kind === "repeat") next = this.then(this.after(first, character), texts);
    else next = this.nothing;
    byCharacter.set(character, next);
    return next;
  }
}
