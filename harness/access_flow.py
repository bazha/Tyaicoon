# SPDX-License-Identifier: GPL-3.0-or-later
"""The hourly flow of access roads for the city traffic table (#45, far_traffic.py), from the sites of access_sites.py.

A site has one number of arrivals and departures an hour. Each lane carries the part of it that drives there: arrivals
from the street to the inner ends, departures from there to the nearest street. siteShares() in
game/src/traffic-access.js does the same for the game, and tests/fixtures/access-shares.json holds both to one answer.
"""

from collections import defaultdict, deque
from math import inf, isfinite

from .access_sites import hourly


def _steps(lanes, incoming, targets, follow):
    """Hops from each lane to the nearest target over the lanes `follow(previous, lane)` lets through."""
    steps = dict.fromkeys(lanes, inf) | dict.fromkeys(targets, 0)
    queue = deque(targets)
    while queue:
        lane = queue.popleft()
        for previous in incoming[lane]:
            if previous in steps and steps[previous] == inf and follow(previous, lane):
                steps[previous] = steps[lane] + 1
                queue.append(previous)
    return steps


def lane_shares(network):
    """{lane ID: (arrivals, departures)}: the part of its site's cars that drives along each lane."""
    lanes = {
        l["id"]: l
        for l in network["lanes"]
        if not l.get("transit") and not l.get("tunnel") and l["trafficRole"] != "restricted-access"
    }
    site = {i: l.get("site") for i, l in lanes.items() if l["trafficRole"] == "local-access"}
    onward, incoming = defaultdict(list), defaultdict(list)
    for m in network["movements"]:
        if m["from"] in lanes and m["to"] in lanes:
            onward[m["from"]].append(m["to"])
            incoming[m["to"]].append(m["from"])

    # An arrival drives to a dead end. A site without one, such as a loop, ends where it is deepest.
    ends = [i for i in site if not onward[i]]
    ended = {site[i] for i in ends}
    depth = {i: 0 for i in site if site[i] not in ended and any(p not in site for p in incoming[i])}
    queue, deepest = deque(depth), {}
    while queue:
        lane = queue.popleft()
        if depth[lane] > depth.get(deepest.get(site[lane]), -1):
            deepest[site[lane]] = lane
        for after in onward[lane]:
            if after in site and site[after] == site[lane] and after not in depth:
                depth[after] = depth[lane] + 1
                queue.append(after)
    inward = _steps(lanes, incoming, [*ends, *deepest.values()], lambda p, l: p in site and site[p] == site[l])
    outward = _steps(lanes, incoming, [i for i in lanes if i not in site], lambda p, l: p in site)

    members = defaultdict(list)
    for i, owner in site.items():
        members[owner].append(i)
    shares = {i: [0.0, 0.0] for i in site}
    for owner, ids in members.items():
        entered = [i for i in ids if isfinite(inward[i])]
        out = [i for i in ids if isfinite(outward[i])]
        mouths = [i for i in entered if any(p not in site for p in incoming[i])]
        far = max((outward[i] for i in out), default=0)
        origins = [i for i in out if not incoming[i]] or [i for i in out if outward[i] == far]
        for kind, steps, starts, along in ((0, inward, mouths, entered), (1, outward, origins, out)):
            for i in starts:
                shares[i][kind] += 1 / len(starts)
            for i in sorted(along, key=lambda i: -steps[i]):
                on = [n for n in onward[i] if steps[n] < steps[i] and (n not in site or site[n] == owner)]
                for n in on:
                    if n in site:
                        shares[n][kind] += shares[i][kind] / len(on)
    return {i: tuple(s) for i, s in shares.items()}


def link_flows(network, links, segments, weekday):
    """{link index: 24 hourly flows} for the table links (far_traffic.road_links) that belong to a site.

    A link takes the lanes between its own vertices, or those of its whole way where the two networks cut it
    differently. A link that is mostly a street stays one.
    """
    data = network["accessSites"]
    sites, shares = {s["id"]: s for s in data["sites"]}, lane_shares(network)
    ways, rates, flows = defaultdict(list), {}, {}
    for l in network["lanes"]:
        if not l.get("transit"):
            ways[l["way"], l["direction"] == "backward"].append(l)
    for index, link in enumerate(links):
        segment = segments[link["segment"]]
        lanes = ways[segment["way"], link["reverse"]]
        nodes = set(segment["nodes"])
        lanes = [l for l in lanes if l["from"] in nodes and l["to"] in nodes] or lanes
        served = [l for l in lanes if l.get("site") in sites]
        metres = sum(l["lengthM"] for l in served)
        if not served or 2 * metres <= sum(l["lengthM"] for l in lanes):
            continue
        # Lanes side by side share the road: the flow is that of the whole direction. The first may be for buses.
        road = sum({(l["from"], l["to"]): l["lengthM"] for l in served}.values())
        total = [0.0] * 24
        for l in served:
            key = l["site"]
            if key not in rates:
                rates[key] = [hourly(sites[key], data["defaults"], weekday, h) for h in range(24)]
            arrivals, departures = shares.get(l["id"], (0, 0))
            for h, (come, go) in enumerate(rates[key]):
                total[h] += (come * arrivals + go * departures) * l["lengthM"] / road
        flows[index] = total
    return flows
