"""
msg_joins.py -- build translated versions of lines a mod joined from RPU lines

A voiced line often replaces two or more RPU lines that were shown together:
the mod adds a new message ID whose English text is RPU lines 218 + 219. When
every English piece is an RPU line of the same file, the same IDs can be joined
in any language RPU has a translation for. Used by msg_localize.py.

Nothing is guessed. A line is left out (the game then shows the English one) if
a piece has no translation, the English contains words that are in no RPU line,
or its punctuation was changed in a way that can't be copied to the translation.
"""

import re
from collections import defaultdict

# {id}{audio}{text}. Text may span several lines, as the game allows.
ENTRY_RE = re.compile(rb"\{[ \t]*(\d+)[ \t]*\}([^{}]*)\{([^}]*)\}([^{}]*)\{([^}]*)\}")
PUNCT = (".", "!", "?", ",")
MAX_BYTES = 1000        # the game rejects the whole file if a field reaches 1024


def parse(data: bytes) -> dict:
    """{id: (audio, text)} as latin-1 strings, so every byte survives."""
    return {int(m[1]): (m[3].decode("latin-1").strip(), m[5].decode("latin-1"))
            for m in ENTRY_RE.finditer(data)}


def flat(text: str) -> str:
    return " ".join(text.split())


def words(text: str) -> tuple:
    return tuple(re.findall(r"[a-z0-9]+", re.sub("['\x91\x92`]", "", text.lower())))


def find_pieces(text: str, base: dict):
    """Fewest RPU lines that make up `text`, as lists of candidate IDs, or None."""
    target = words(text)
    by_words = defaultdict(list)
    for num, (_, t) in base.items():
        w = words(t)
        if w and target and w[0] in target:
            by_words[w].append(num)
    best = {0: []}
    for pos in range(len(target)):
        if pos not in best:
            continue
        for w, ids in by_words.items():
            end = pos + len(w)
            if target[pos:end] == w and (end not in best or len(best[pos]) + 1 < len(best[end])):
                best[end] = best[pos] + [ids]
    return best.get(len(target)) if target else None


def choose(num: int, pieces: list, base: dict, text: str) -> list:
    """Pick one ID per piece when RPU has the same English under several."""
    picked = []
    for n, ids in enumerate(pieces):
        near = [i for other in pieces[:n] + pieces[n + 1:] if len(other) == 1 for i in other]
        picked.append(min(ids, key=lambda i: (
            flat(base[i][1]) not in flat(text),             # same punctuation
            i % 1000 != num % 1000,                         # 2214 was made from 214
            min((abs(i - o) for o in near), default=0),     # next to the other piece
            i)))
    return picked


def split_like(text: str, pieces: list, base: dict):
    """Cut the mod's English text where its pieces meet."""
    spans, pos = [], 0
    tokens = list(re.finditer(r"[a-z0-9]+(?:['\x91\x92`]+[a-z0-9]+)*", text.lower()))
    # Count letters, not tokens: apostrophes can split words differently.
    letters = [(m.start() + k) for m in tokens for k, ch in enumerate(m[0]) if ch.isalnum() and ch.isascii()]
    for i in pieces:
        size = sum(len(w) for w in words(base[i][1]))
        spans.append((letters[pos], letters[pos + size - 1] + 1))
        pos += size
    return spans


def tail(s: str) -> str:
    return re.search(r"[^\w]*$", s)[0].replace(" ", "")


def head(s: str) -> str:
    return re.match(r"[^\w]*", s)[0].replace(" ", "")


def close(text: str, mark: str, lang: str):
    """End `text` with `mark` instead of a comma or nothing, or None."""
    core = text.rstrip().rstrip(",").rstrip()
    if core.endswith((".", "!", "?")):
        return core
    if lang == "spanish" and mark in "!?" and not {"!": "\xa1", "?": "\xbf"}[mark] in core:
        return None                                         # would lack the opening mark
    return core + mark


def join(num: int, text: str, base: dict, foreign: dict, lang: str = ""):
    """Translated text for one added line, or (None, reason)."""
    pieces = find_pieces(text, base)
    if pieces is None:
        return None, "not a join"
    ids = choose(num, pieces, base, text)
    if any(i not in foreign for i in ids):
        return None, "piece missing"
    for i in ids:
        if len(words(base[i][1])) > 2 and flat(foreign[i][1]) == flat(base[i][1]):
            return None, "piece not translated"
    english = flat(text)
    if len(ids) == 1 and flat(base[ids[0]][1]) == english:
        return foreign[ids[0]][1], ids                      # keep spaces of fragments
    out = [flat(foreign[i][1]) for i in ids]
    if flat(" ".join(base[i][1] for i in ids)).replace(" ", "") != english.replace(" ", ""):
        # The mod changed punctuation where pieces meet or at the ends.
        spans = split_like(english, ids, base)
        for n, i in enumerate(ids):
            old = flat(base[i][1])
            end = spans[n + 1][0] if n + 1 < len(ids) else len(english)
            between = english[spans[n][1]:end].replace(" ", "")
            nxt = flat(base[ids[n + 1]][1]) if n + 1 < len(ids) else ""
            if n == 0 and head(old) and not head(english).startswith(head(old)):
                if head(old) not in PUNCT or not out[0].startswith(head(old)):
                    return None, "punctuation"
                out[0] = out[0][len(head(old)):].lstrip()
            if between == tail(old) + head(nxt):
                continue
            if tail(old) not in (",", "") or (tail(old) == "," and not out[n].endswith(",")):
                return None, "punctuation"
            if head(nxt) == "" and between in (".", "!", "?", "..."):
                pass
            elif head(nxt) in PUNCT and between == head(nxt) and out[n + 1].startswith(between):
                out[n + 1] = out[n + 1][len(between):].lstrip()
            else:
                return None, "punctuation"
            out[n] = close(out[n], between, lang)
            if out[n] is None:
                return None, "punctuation"
    result = ""
    for part in filter(None, out):
        if part[0] in ".," and result:
            # The piece starts with the end of the previous sentence.
            if part[0] == ",":
                result = result.rstrip(".")
            elif not part.startswith("..") and result.endswith((".", "!", "?")):
                part = part[1:].lstrip()
                result += " " if part else ""
            result += part
        else:
            result += (" " if result else "") + part
    if len(result) > MAX_BYTES:
        return None, "too long"
    return result, ids


def add_joins(data: bytes, english: dict, base: dict, lang: str = ""):
    """Append the joined lines `data` lacks. Returns (data, added, skipped)."""
    foreign = parse(data)
    added, skipped = [], []
    for num in sorted(set(english) - set(foreign) - set(base)):
        tag, text = english[num]
        result, info = join(num, text, base, foreign, lang)
        if result is None:
            skipped.append((num, info))
        else:
            added.append((num, tag, result, info))
    if added:
        rows = "".join(f"{{{n}}}{{{tag}}}{{{t}}}\r\n" for n, tag, t, _ in added)
        data = data.rstrip(b"\r\n \x1a") + b"\r\n\r\n" + rows.encode("latin-1")
    return data, added, skipped
