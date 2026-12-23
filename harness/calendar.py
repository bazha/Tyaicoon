# SPDX-License-Identifier: GPL-3.0-or-later
"""The calendar of a city: when things stand, are lit, are open and perform (docs/BUILD.md, City calendar).

A study names shared rules and the installations or activities that follow them. The build checks the file and puts it into the
scene itself. It holds no geometry: an entry may name a decoration group (decorations.py), whose own days then say when it
stands. All times are local to the clock of the scene. The game works out the state at the instant shown."""

import json
import re
from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones

from .decorations import _ID, fields, number, window

WEEKDAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
KINDS = ("stands", "lit", "open", "performs")      # each is also the key of an entry that names a rule of this kind
DAY = 24 * 60
_TIME = re.compile(r"([01][0-9]|2[0-3]):[0-5][0-9]")
_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_MOMENT = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]")


def identifier(value, where):
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise ValueError(f"{where} needs an id in small letters, digits and hyphens, got {value!r}")
    return value


def minutes(value, where, *, end=False):
    """Minutes after local midnight. Only the end of an interval may be 24:00."""
    if end and value == "24:00":
        return DAY
    if not isinstance(value, str) or not _TIME.fullmatch(value):
        raise ValueError(f"{where} needs a time as HH:MM{' up to 24:00' if end else ''}, got {value!r}")
    return int(value[:2]) * 60 + int(value[3:])


def intervals(rows, where):
    """The intervals of one day in order, and the same in minutes after its midnight. Past 1440 one runs into the next day."""
    if not isinstance(rows, list):
        raise ValueError(f"{where} needs a list of intervals, empty for a closed day")
    out = []
    for row in rows:
        if not isinstance(row, (list, tuple)) or len(row) != 2:
            raise ValueError(f"Each interval of {where} needs a start and an end, got {row!r}")
        start, end = minutes(row[0], where), minutes(row[1], where, end=True)
        if start == end:
            raise ValueError(f"{where} has an empty interval: {row[0]} to {row[1]}. Use 00:00 to 24:00 for a whole day")
        out.append(((start, end if end > start else end + DAY), list(row)))
    out.sort(key=lambda item: item[0])
    for (before, a), (after, b) in zip(out, out[1:]):
        if after[0] < before[1]:
            raise ValueError(f"{where} has intervals that overlap: {a[0]} to {a[1]} and {b[0]} to {b[1]}")
    return [row for _, row in out], [span for span, _ in out]


def compile_hours(hours, where):
    """Weekly hours and the dates that replace a whole day. A weekday left out stays out: its hours are unknown."""
    fields(hours, where, optional=("weekly", "dates"))
    weekly, dates = hours.get("weekly", {}), hours.get("dates", {})
    fields(weekly, f"{where}.weekly", optional=WEEKDAYS)
    if not isinstance(dates, dict):
        raise ValueError(f"{where}.dates needs to be an object, each day under its date")
    if not weekly and not dates:
        raise ValueError(f"{where} needs a day in weekly or dates")
    week, spans = {}, {}
    for day in WEEKDAYS:
        if day in weekly:
            week[day], spans[day] = intervals(weekly[day], f"{where}.weekly.{day}")
    for day, following in zip(WEEKDAYS, WEEKDAYS[1:] + WEEKDAYS[:1]):
        if spans.get(day) and spans.get(following) and spans[day][-1][1] - DAY > spans[following][0][0]:
            raise ValueError(f"{where}.weekly.{day} runs past midnight into the hours of {following}: "
                             f"{' to '.join(week[day][-1])} and {' to '.join(week[following][0])}")
    replaced = {}
    for day in sorted(dates):
        real_date(day, f"{where}.dates")
        replaced[day] = intervals(dates[day], f"{where}.dates.{day}")[0]
    return {"weekly": week, "dates": replaced}


def real_date(day, where):
    try:
        if not _DATE.fullmatch(day):
            raise ValueError
        date.fromisoformat(day)
    except ValueError:
        raise ValueError(f"{where} needs real dates as YYYY-MM-DD, got {day!r}") from None


def moment(value, where):
    try:
        if not isinstance(value, str) or not _MOMENT.fullmatch(value):
            raise ValueError
        return datetime.fromisoformat(value)
    except ValueError:
        raise ValueError(f"{where} needs a local date and time as YYYY-MM-DDTHH:MM, got {value!r}") from None


def compile_lit(rule, where):
    fields(rule, where, ("kind",), ("follows", "until", "hours", "level"))
    if ("follows" in rule) == ("hours" in rule):
        raise ValueError(f"{where} needs either follows or hours")
    out = {"kind": "lit"}
    if "hours" in rule:
        if "until" in rule:
            raise ValueError(f"{where} may not have until beside hours")
        out["hours"] = compile_hours(rule["hours"], f"{where}: hours")
    else:
        if rule["follows"] != "lamps":
            raise ValueError(f"{where}: follows needs to be 'lamps', got {rule['follows']!r}")
        out["follows"] = "lamps"
        if "until" in rule:
            # The evening is counted from noon to noon, so noon itself would leave nothing of it.
            if minutes(rule["until"], f"{where}: until") == DAY // 2:
                raise ValueError(f"{where}: until may not be 12:00, where the evening begins")
            out["until"] = rule["until"]
    out["level"] = number(rule.get("level", 1), f"{where}: level", 0)
    if out["level"] > 1:
        raise ValueError(f"{where}: level needs to be from 0 to 1, got {out['level']!r}")
    return out


def skipped(local, zone):
    """Whether the clocks of the zone skip this wall time when they are put forward."""
    return local.replace(tzinfo=zone).astimezone(timezone.utc).astimezone(zone).replace(tzinfo=None) != local


def compile_shows(rule, where, seen, zone):
    fields(rule, where, ("kind", "shows"))
    if not isinstance(rule["shows"], list) or not rule["shows"]:
        raise ValueError(f"{where}: shows needs a list of one or more shows")
    shows = []
    for show in rule["shows"]:
        named = f"{where}: show {show.get('id')!r}" if isinstance(show, dict) else f"{where}: a show"
        fields(show, named, ("id", "start", "end"))
        if identifier(show["id"], named) in seen:
            raise ValueError(f"{named} needs an id of its own in the calendar")
        seen.add(show["id"])
        start, end = moment(show["start"], f"{named}: start"), moment(show["end"], f"{named}: end")
        if end <= start:
            raise ValueError(f"{named}: end is not after start: {show['start']} and {show['end']}")
        # Both times then are the instant of the change, and the show would never play.
        if zone and end.date() == start.date() and skipped(start, zone) and skipped(end, zone):
            raise ValueError(f"{named}: start and end are both in the hour the clocks skip that night: {show['start']} and {show['end']}")
        shows.append({key: show[key] for key in ("id", "start", "end")})
    return {"kind": "performs", "shows": shows}


def compile_rule(rule, where, shows, zone=None):
    kind = rule.get("kind") if isinstance(rule, dict) else None
    if kind == "stands":
        fields(rule, where, ("kind", "from", "to"))
        return {"kind": "stands", **window(rule, f"{where} (from, to)")}
    if kind == "lit":
        return compile_lit(rule, where)
    if kind == "open":
        fields(rule, where, ("kind", "hours"))
        return {"kind": "open", "hours": compile_hours(rule["hours"], f"{where}: hours")}
    if kind == "performs":
        return compile_shows(rule, where, shows, zone)
    raise ValueError(f"{where} needs a kind: {', '.join(KINDS)}")


def bind(entry, group, rules, where):
    """The days of a decoration group are the presence of its entry. The rule is named after its days, so that groups with
    the same days share it."""
    days = {"kind": "stands", "from": group["from"], "to": group["to"]}
    if "stands" in entry:
        if rules[entry["stands"]] != days:
            raise ValueError(f"{where}: stands contradicts decoration {group['id']!r}, which stands from {days['from']} to {days['to']}. "
                             "Leave stands out")
        return
    name = f"stands-{days['from']}-to-{days['to']}"
    if rules.setdefault(name, days) != days:
        raise ValueError(f"Calendar rule {name!r} has the id that the days of decoration {group['id']!r} need")
    entry["stands"] = name


def compile_calendar(document, scene):
    """The `calendar` of the scene. A compiled calendar compiles to itself, so validation.py checks one the same way."""
    fields(document, "The calendar file", ("version", "rules", "entries"))
    if type(document["version"]) is not int or document["version"] != 1:
        raise ValueError("Unknown version of the calendar file")
    zone_name = (scene.get("clock") or {}).get("timeZone")
    if not zone_name or not isinstance(zone_name, str):
        raise ValueError("A calendar needs a clock with a timeZone in the area")
    try:
        zone = ZoneInfo(zone_name)
    except (ZoneInfoNotFoundError, ValueError):
        # A machine without a time zone database cannot tell, and the game has its own.
        if available_timezones():
            raise ValueError(f"A calendar needs a clock with a timeZone that exists, got {zone_name!r}") from None
        zone = None
    if not isinstance(document["rules"], dict) or not isinstance(document["entries"], list):
        raise ValueError("The calendar file needs rules as an object and entries as a list")
    shows = set()
    rules = {}
    for name, rule in document["rules"].items():
        identifier(name, f"Calendar rule {name!r}")
        rules[name] = compile_rule(rule, f"Calendar rule {name!r}", shows, zone)
    groups = {group["id"]: group for group in scene.get("decorations", ())}
    entries, bound = {}, {}
    for row in document["entries"]:
        where = f"Calendar entry {row.get('id')!r}" if isinstance(row, dict) else "A calendar entry"
        fields(row, where, ("id",), ("site", "decoration", *KINDS))
        if identifier(row["id"], where) in entries:
            raise ValueError(f"{where} needs an id of its own")
        if "site" in row and (not isinstance(row["site"], str) or not row["site"].strip()):
            raise ValueError(f"{where}: site needs a name, got {row['site']!r}")
        for kind in KINDS:
            if kind not in row:
                continue
            if not isinstance(row[kind], str) or row[kind] not in rules:
                raise ValueError(f"{where}: {kind} names a rule that is not there: {row[kind]!r}")
            if rules[row[kind]]["kind"] != kind:
                raise ValueError(f"{where}: {kind} names rule {row[kind]!r} of the kind {rules[row[kind]]['kind']}")
        # The game also knows a group by its own id, so another entry under that id would hide it from the diagnostics.
        if row["id"] in groups and row.get("decoration") != row["id"]:
            raise ValueError(f"{where}: id is the id of a decoration group. Add decoration: {row['id']!r}, or choose another id")
        entry = entries[row["id"]] = dict(row)
        if "decoration" in row:
            group = row["decoration"]
            if not isinstance(group, str) or group not in groups:
                raise ValueError(f"{where}: decoration names a group that is not there: {group!r}")
            if group in bound:
                raise ValueError(f"{where}: decoration {group!r} already belongs to entry {bound[group]!r}")
            bound[group] = row["id"]
            bind(entry, groups[group], rules, where)
    used = {entry[kind] for entry in entries.values() for kind in KINDS if kind in entry}
    if unused := [name for name in rules if name not in used]:
        raise ValueError(f"Calendar rule {unused[0]!r} is not used by any entry")
    return {"version": 1, "rules": rules, "entries": list(entries.values())}


def unique(pairs):
    """An object of the file, refusing a key given twice: JSON would keep only the last rule or date without a word."""
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError(f"The calendar file has {key!r} twice in one object" + (f", the one of {out['id']!r}" if "id" in out else ""))
        out[key] = value
    return out


def schedule(context, scene):
    """Put the calendar of the study into the scene, after its decorations."""
    text = context.reference(context.config["calendar_file"]).read_text(encoding="utf-8")
    calendar = compile_calendar(json.loads(text, object_pairs_hook=unique), scene)
    if calendar["entries"]:
        scene["calendar"] = calendar
