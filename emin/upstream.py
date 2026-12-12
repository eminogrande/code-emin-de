"""Generated from https://github.com/slavingia/mote/tree/3af92dc96004cf95d06b3fcc41947523405ca912 via scripts/sync_mote.py. See LICENSE.mote."""


import re
from datetime import datetime, timedelta


UNITS = {"m": 1, "h": 60, "d": 1440}


def parse(path):
    """(keys, prompt) of one event file."""
    m = re.match(r"---\n(.*?)\n---\n?(.*)", text := path.read_text(errors="replace"), re.S)
    if not m:
        return {}, text.strip()
    pairs = (line.split(":", 1) for line in m.group(1).splitlines() if ":" in line and not line.startswith("#"))
    return {k.strip(): v.strip() for k, v in pairs}, m.group(2).strip()


def field(spec, low, high):
    """One cron field as a set of numbers: `*`, `5`, `1-5`, `*/15`, `0-30/10`, and lists of these."""
    out = set()
    for part in spec.split(","):
        span, _, step = part.partition("/")
        first, _, last = span.partition("-")
        start = low if first == "*" else int(first)
        end = high if first == "*" or (step and not last) else int(last or first)
        if not low <= start <= end <= high:
            raise ValueError(f"{part} is not in {low}-{high}")
        out.update(range(start, end + 1, int(step or 1)))
    return out


def following(when, after):
    """The first time of `when` that is later than `after`, or None. A bad `when` raises ValueError."""
    if m := re.fullmatch(r"every\s+(\d+)\s*([mhd])\w*", when):
        return after + timedelta(minutes=max(1, int(m[1])) * UNITS[m[2]])
    f = when.split()
    if len(f) != 5:
        at = datetime.fromisoformat(when)
        at = at.astimezone().replace(tzinfo=None) if at.tzinfo else at
        return at if at > after else None
    minute, hour, day, month, weekday = (field(s, a, b) for s, (a, b) in
                                         zip(f, ((0, 59), (0, 23), (1, 31), (1, 12), (0, 7))))
    weekday = {d % 7 for d in weekday}  # 0 and 7 are both Sunday

    def on(t):  # as cron does: with a day and a weekday both given, either one is enough
        a, b = t.day in day, (t.weekday() + 1) % 7 in weekday
        return (a or b) if f[2] != "*" and f[4] != "*" else (a and b)

    t = after.replace(second=0, microsecond=0) + timedelta(minutes=1)
    for _ in range(3000):  # more than eight years of days: enough for 29 February
        if t.month not in month or not on(t):
            t = (t + timedelta(days=1)).replace(hour=0, minute=0)
        elif t.hour not in hour:
            t = (t + timedelta(hours=1)).replace(minute=0)
        elif t.minute not in minute:
            t += timedelta(minutes=1)
        else:
            return t
    return None


BEFORE, AFTER, HEAD = 2, 6, 400


def parts(lines, terms):
    """The windows of lines around the hits, as (first line, last line, the terms found there). Hits that are near
    each other are one window."""
    start = end = None
    for n, line in enumerate(lines):
        if any(t in line.lower() for t in terms):
            if start is not None and n - BEFORE > end:
                yield start, end
                start = None
            start, end = max(0, n - BEFORE) if start is None else start, min(len(lines) - 1, n + AFTER)
    if start is not None:
        yield start, end


def signature(tool):
    schema = tool.get("inputSchema") or {}
    required = set(schema.get("required", []))
    args = ", ".join(
        f"{name}{'' if name in required else '?'}: {p.get('type', 'any')}"
        for name, p in (schema.get("properties") or {}).items()
    )
    summary = " ".join((tool.get("description") or "").split())
    if len(summary) > 160:
        summary = summary[:157] + "..."
    return f"{tool['name']}({args})" + (f" - {summary}" if summary else "")


def _schema(name, description, required, **props):
    return {"name": name, "description": description,
            "input_schema": {"type": "object", "properties": props, "required": required}}
