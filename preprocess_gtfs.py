#!/usr/bin/env python3
"""
Asturias Rail Frequency & Coverage Explorer — GTFS Preprocessor

Reads a national Renfe static GTFS zip archive (without modifying it),
filters to Asturias rail lines (Cercanías Broad Gauge + Ancho Métrico / FEVE)
on a representative Monday weekday schedule, computes Morning Peak (07:00–09:00)
and Off-Peak (10:00–15:00) frequencies, simplifies track shapes, and exports
a lightweight ./summary.json for the web dashboard.
"""

import argparse
import csv
import glob
import io
import json
import math
import os
import re
import sys
import zipfile
from collections import Counter, defaultdict
from pathlib import Path

# Geographic bounding box for Asturias
BBOX = {
    "lat_min": 42.85,
    "lat_max": 43.70,
    "lon_min": -7.25,
    "lon_max": -4.50,
}

# Analysis windows (seconds from midnight)
PEAK_START, PEAK_END = 7 * 3600, 9 * 3600       # 07:00–09:00 (2 hours)
OFFPEAK_START, OFFPEAK_END = 10 * 3600, 15 * 3600  # 10:00–15:00 (5 hours)

# Canonical line display order for Asturias
LINE_ORDER = ["C1", "C2", "C3", "C4", "C5", "C5a", "C6", "C7", "C8"]


def open_clean_csv(zf: zipfile.ZipFile, filename: str):
    """Yield dict rows from a CSV inside the GTFS zip with whitespace stripped."""
    with zf.open(filename) as raw:
        text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
        reader = csv.reader(text)
        headers = [h.strip() for h in next(reader)]
        for row in reader:
            if not row:
                continue
            yield {headers[i]: row[i].strip() for i in range(min(len(headers), len(row)))}


def time_to_seconds(t: str) -> int:
    """Convert GTFS HH:MM:SS (supports >= 24:00:00) into seconds."""
    h, m, s = t.split(":")
    return int(h) * 3600 + int(m) * 60 + int(s)


def rdp_simplify(points: list, epsilon: float = 0.0007) -> list:
    """Ramer-Douglas-Peucker polyline simplification for lightweight map shapes."""
    if len(points) <= 2:
        return points

    # Iterative stack-based RDP to avoid recursion depth limits on long shapes
    keep = [False] * len(points)
    keep[0] = True
    keep[-1] = True
    stack = [(0, len(points) - 1)]

    while stack:
        start, end = stack.pop()
        if end - start <= 1:
            continue
        x1, y1 = points[start]
        x2, y2 = points[end]
        dx = x2 - x1
        dy = y2 - y1
        denom = math.hypot(dx, dy)

        max_dist = -1.0
        index = start
        for i in range(start + 1, end):
            px, py = points[i]
            if denom == 0:
                dist = math.hypot(px - x1, py - y1)
            else:
                dist = abs(dy * px - dx * py + x2 * y1 - y2 * x1) / denom
            if dist > max_dist:
                max_dist = dist
                index = i

        if max_dist > epsilon:
            keep[index] = True
            stack.append((start, index))
            stack.append((index, end))

    return [[round(p[0], 5), round(p[1], 5)] for p, k in zip(points, keep) if k]


def select_representative_monday(zf: zipfile.ZipFile):
    """
    Select active service_ids for a single representative weekday (Monday).
    Renfe's calendar.txt emits one service_id per date (start_date == end_date),
    so we pick one representative Monday rather than summing across all Mondays.
    """
    names = set(zf.namelist())
    if "calendar.txt" in names:
        cal_rows = list(open_clean_csv(zf, "calendar.txt"))
        monday_rows = [r for r in cal_rows if r.get("monday") == "1"]
        if not monday_rows:
            raise RuntimeError("No Monday services found in calendar.txt")

        # Group Monday rows by start_date; prefer a regular non-holiday Monday
        dates = sorted({r["start_date"] for r in monday_rows})
        regular_mondays = [
            d for d in dates
            if not ("1220" <= d[4:] <= "1231" or "0101" <= d[4:] <= "0107")
        ]
        chosen_date = regular_mondays[0] if regular_mondays else dates[len(dates) // 2]

        # Include any Monday row active on chosen_date
        active_sids = {
            r["service_id"]
            for r in monday_rows
            if r["start_date"] <= chosen_date <= r["end_date"]
        }
        return active_sids, {
            "source_file": "calendar.txt",
            "representative_date": f"{chosen_date[:4]}-{chosen_date[4:6]}-{chosen_date[6:8]}",
            "weekday": "Monday",
            "calendar_date_range": [
                f"{min(r['start_date'] for r in cal_rows)[:4]}-{min(r['start_date'] for r in cal_rows)[4:6]}-{min(r['start_date'] for r in cal_rows)[6:8]}",
                f"{max(r['end_date'] for r in cal_rows)[:4]}-{max(r['end_date'] for r in cal_rows)[4:6]}-{max(r['end_date'] for r in cal_rows)[6:8]}",
            ],
            "note": (
                "Renfe's calendar.txt assigns one service_id per individual calendar day "
                "(start_date == end_date). A single representative Monday was selected to "
                "avoid multi-week trip duplication; all Mondays in the feed share identical "
                "Asturias schedules."
            ),
        }

    if "calendar_dates.txt" in names:
        cd_rows = list(open_clean_csv(zf, "calendar_dates.txt"))
        added = [r for r in cd_rows if r.get("exception_type") == "1"]
        dates = sorted({r["date"] for r in added})
        chosen_date = dates[len(dates) // 2]
        active_sids = {r["service_id"] for r in added if r["date"] == chosen_date}
        return active_sids, {
            "source_file": "calendar_dates.txt",
            "representative_date": f"{chosen_date[:4]}-{chosen_date[4:6]}-{chosen_date[6:8]}",
            "weekday": "Fallback date",
            "note": "calendar.txt absent; selected representative date from calendar_dates.txt.",
        }

    raise RuntimeError("Neither calendar.txt nor calendar_dates.txt found in GTFS archive.")


def clean_corridor_name(short_name: str, raw_long_name: str, top_od_pair: tuple) -> str:
    """Produce a clean, human-readable corridor name, fixing known GTFS metadata typos."""
    # For C7, Renfe GTFS erroneously lists 'Gijon (Sanz Crespo) - San Esteban' even though
    # all scheduled trips run Oviedo <-> San Esteban (verified from stop_times.txt).
    if short_name == "C7" and top_od_pair:
        a, b = top_od_pair
        if "Oviedo" in (a, b) and "San Esteban" in (a, b):
            return "Oviedo – San Esteban"

    # Normalize Renfe's padded 'Origin          -Destination' format
    if "-" in raw_long_name:
        parts = [p.strip() for p in raw_long_name.split("-", 1)]
        if len(parts) == 2 and parts[0] and parts[1]:
            replacements = {
                "Gijon (Sanz Crespo)": "Gijón-Sanz Crespo",
                "Puente L.Fierros": "Puente de los Fierros",
                "La Pola De Llaviana/Pola De Laviana": "Pola de Laviana",
                "L'infiestu Apd": "Infiesto Apeadero",
                "Col.lanzo": "Collanzo",
                "Baíña": "Baiña",
            }
            p0 = replacements.get(parts[0], parts[0])
            p1 = replacements.get(parts[1], parts[1])
            if short_name == "C5a":
                return f"{p0} – {p1} (Directo)"
            return f"{p0} – {p1}"

    if top_od_pair:
        return f"{top_od_pair[0]} – {top_od_pair[1]}"
    return raw_long_name


def detect_network(stop_ids: set) -> str:
    """
    Distinguish Cercanías Broad Gauge (Ancho Ibérico) from Ancho Métrico (formerly FEVE)
    using Adif/Renfe station ID conventions: Ancho Métrico stops carry '05xxx' IDs,
    whereas Broad Gauge stations carry '15xxx'/'16xxx' IDs.
    """
    if not stop_ids:
        return "Cercanías (Broad Gauge)"
    metric_count = sum(1 for sid in stop_ids if sid.startswith("05"))
    ratio = metric_count / len(stop_ids)
    if ratio >= 0.5:
        return "Ancho Métrico (Narrow Gauge)"
    return "Cercanías (Broad Gauge)"


def process_gtfs(zip_path: str, output_path: str, source_label: str = None):
    print(f"Reading GTFS archive: {zip_path}")
    with zipfile.ZipFile(zip_path, "r") as zf:
        # 1. Load stops & filter to Asturias geographic bounding box
        all_stops = {}
        ast_stops = {}
        for s in open_clean_csv(zf, "stops.txt"):
            try:
                lat = float(s["stop_lat"])
                lon = float(s["stop_lon"])
            except (ValueError, KeyError):
                continue
            stop_obj = {
                "stop_id": s["stop_id"],
                "name": s["stop_name"],
                "lat": round(lat, 6),
                "lon": round(lon, 6),
            }
            all_stops[s["stop_id"]] = stop_obj
            if (
                BBOX["lat_min"] <= lat <= BBOX["lat_max"]
                and BBOX["lon_min"] <= lon <= BBOX["lon_max"]
            ):
                ast_stops[s["stop_id"]] = stop_obj

        print(f"Loaded {len(all_stops):,} total stops; {len(ast_stops):,} within Asturias bbox.")

        # 2. Representative weekday service_ids
        active_sids, cal_meta = select_representative_monday(zf)
        print(f"Selected representative {cal_meta['weekday']}: {cal_meta['representative_date']} ({len(active_sids)} active service_ids)")

        # 3. Load routes and Monday rail trips (route_type == '2')
        routes_raw = {r["route_id"]: r for r in open_clean_csv(zf, "routes.txt")}
        monday_trips = {}
        excluded_bus_trips = 0
        for t in open_clean_csv(zf, "trips.txt"):
            if t["service_id"] not in active_sids:
                continue
            r = routes_raw.get(t["route_id"])
            if not r:
                continue
            if r.get("route_type") != "2":
                # Track late-evening replacement buses separately
                if t["route_id"].startswith("20T"):
                    excluded_bus_trips += 1
                continue
            monday_trips[t["trip_id"]] = t

        print(f"Active Monday rail trips nationwide: {len(monday_trips):,} (excluded {excluded_bus_trips} Asturias bus-replacement trips)")

        # 4. Stream stop_times.txt once for all active Monday rail trips
        trip_stops = defaultdict(list)
        with zf.open("stop_times.txt") as raw:
            text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
            reader = csv.reader(text)
            headers = [h.strip() for h in next(reader)]
            i_tid = headers.index("trip_id")
            i_dep = headers.index("departure_time")
            i_sid = headers.index("stop_id")
            i_seq = headers.index("stop_sequence")
            for row in reader:
                if not row:
                    continue
                tid = row[i_tid].strip()
                if tid in monday_trips:
                    trip_stops[tid].append((
                        int(row[i_seq].strip()),
                        row[i_sid].strip(),
                        row[i_dep].strip(),
                    ))

        for tid in trip_stops:
            trip_stops[tid].sort(key=lambda x: x[0])

        # 5. Identify routes belonging to Asturias:
        #    Must touch Asturias bbox AND have >= 50% of their served stops inside Asturias bbox.
        #    (Excludes peripheral spillover from León 47T, Bilbao 60T, and Cantabria 62T.)
        route_id_stops = defaultdict(set)
        for tid, sts in trip_stops.items():
            rid = monday_trips[tid]["route_id"]
            for _, sid, _ in sts:
                route_id_stops[rid].add(sid)

        ast_route_ids = set()
        spillover_excluded = []
        for rid, sids in route_id_stops.items():
            in_bbox = sum(1 for sid in sids if sid in ast_stops)
            if in_bbox == 0:
                continue
            if in_bbox / len(sids) >= 0.5:
                ast_route_ids.add(rid)
            else:
                r = routes_raw[rid]
                spillover_excluded.append(f"{rid} ({r['route_short_name']}: {in_bbox}/{len(sids)} stops in bbox)")

        print(f"Asturias directional route_ids retained: {len(ast_route_ids)}; peripheral spillover excluded: {len(spillover_excluded)}")

        # 6. Aggregate directional & short-turn route_ids into logical Asturias lines (by short_name)
        lines_trips = defaultdict(list)
        lines_rids = defaultdict(list)
        for tid, t in monday_trips.items():
            rid = t["route_id"]
            if rid in ast_route_ids and tid in trip_stops:
                short = routes_raw[rid]["route_short_name"]
                lines_trips[short].append(tid)
                if rid not in lines_rids[short]:
                    lines_rids[short].append(rid)

        # 7. Load & simplify shapes.txt for selected Asturias lines
        preferred_shapes = {}
        for short, tids in lines_trips.items():
            # Prefer canonical non-_INV shape_id if present
            sids = Counter(monday_trips[tid].get("shape_id", "") for tid in tids if monday_trips[tid].get("shape_id"))
            non_inv = [s for s in sids if not s.endswith("_INV")]
            if non_inv:
                preferred_shapes[short] = sorted(non_inv)[0]
            elif sids:
                preferred_shapes[short] = sids.most_common(1)[0][0]

        needed_shape_ids = set(preferred_shapes.values())
        raw_shapes = defaultdict(list)
        if "shapes.txt" in zf.namelist() and needed_shape_ids:
            for row in open_clean_csv(zf, "shapes.txt"):
                shid = row["shape_id"]
                if shid in needed_shape_ids:
                    raw_shapes[shid].append((
                        int(row["shape_pt_sequence"]),
                        float(row["shape_pt_lat"]),
                        float(row["shape_pt_lon"]),
                    ))
            for shid in raw_shapes:
                raw_shapes[shid].sort(key=lambda x: x[0])

        # 8. Compute metrics per logical line
        route_summaries = []
        all_served_stop_ids = set()
        networks_found = set()

        def line_sort_key(short):
            return (LINE_ORDER.index(short) if short in LINE_ORDER else 999, short)

        for short in sorted(lines_trips.keys(), key=line_sort_key):
            tids = lines_trips[short]
            rids = sorted(lines_rids[short])
            # Pick primary route_id (the one with most trips)
            rid_counts = Counter(monday_trips[tid]["route_id"] for tid in tids)
            primary_rid = rid_counts.most_common(1)[0][0]
            primary_route = routes_raw[primary_rid]

            # Gather stops served (ordered along the longest trip, plus any extra branch stops)
            longest_tid = max(tids, key=lambda tid: len(trip_stops[tid]))
            ordered_stop_ids = []
            seen = set()
            for _, sid, _ in trip_stops[longest_tid]:
                if sid in ast_stops and sid not in seen:
                    ordered_stop_ids.append(sid)
                    seen.add(sid)
            for tid in tids:
                for _, sid, _ in trip_stops[tid]:
                    if sid in ast_stops and sid not in seen:
                        ordered_stop_ids.append(sid)
                        seen.add(sid)

            stop_id_set = set(ordered_stop_ids)
            all_served_stop_ids.update(stop_id_set)
            network = detect_network(stop_id_set)
            networks_found.add(network)

            # Determine top OD pair for clean corridor verification
            od_counts = Counter()
            for tid in tids:
                sts = trip_stops[tid]
                od_counts[(all_stops[sts[0][1]]["name"], all_stops[sts[-1][1]]["name"])] += 1
            top_od = od_counts.most_common(1)[0][0] if od_counts else None

            long_name = clean_corridor_name(short, primary_route["route_long_name"], top_od)

            # Count unique trips departing origin inside each window
            peak_trips = 0
            offpeak_trips = 0
            for tid in tids:
                first_dep_sec = time_to_seconds(trip_stops[tid][0][2])
                if PEAK_START <= first_dep_sec < PEAK_END:
                    peak_trips += 1
                if OFFPEAK_START <= first_dep_sec < OFFPEAK_END:
                    offpeak_trips += 1

            peak_tph = round(peak_trips / 2.0, 2)
            offpeak_tph = round(offpeak_trips / 5.0, 2)

            # Color (ensure leading '#')
            raw_color = primary_route.get("route_color", "").lstrip("#")
            color = f"#{raw_color}" if len(raw_color) == 6 else "#334155"

            # Simplified polyline coordinates
            shid = preferred_shapes.get(short)
            shape_coords = []
            if shid and shid in raw_shapes:
                pts = [(lat, lon) for _, lat, lon in raw_shapes[shid]]
                shape_coords = rdp_simplify(pts, epsilon=0.0007)

            route_summaries.append({
                "route_id": f"20_{short}",
                "source_route_ids": rids,
                "short_name": short,
                "long_name": long_name,
                "network": network,
                "color": color,
                "stop_count": len(ordered_stop_ids),
                "daily_trips": len(tids),
                "peak_trips": peak_trips,
                "offpeak_trips": offpeak_trips,
                "peak_tph": peak_tph,
                "offpeak_tph": offpeak_tph,
                "stops": [
                    {
                        "stop_id": sid,
                        "name": ast_stops[sid]["name"],
                        "lat": ast_stops[sid]["lat"],
                        "lon": ast_stops[sid]["lon"],
                    }
                    for sid in ordered_stop_ids
                ],
                "shape": shape_coords,
            })

        # Build final summary payload
        ordered_networks = sorted(
            networks_found,
            key=lambda n: 0 if "Cercanías" in n else 1,
        )

        summary = {
            "metadata": {
                "title": "Asturias Rail Frequency & Coverage Explorer",
                "agency": "Renfe Cercanías (Núcleo de Asturias)",
                "source_zip": source_label or os.path.basename(zip_path),
                "calendar": cal_meta,
                "bounding_box": BBOX,
                "windows": {
                    "peak": {"label": "Morning Peak (07:00–09:00)", "hours": 2},
                    "offpeak": {"label": "Off-Peak (10:00–15:00)", "hours": 5},
                },
                "networks": ordered_networks,
                "feve_included": "Ancho Métrico (Narrow Gauge)" in networks_found,
                "feve_note": (
                    "Both Broad Gauge Cercanías (C1–C3, Adif 15xxx/16xxx stations) and "
                    "Ancho Métrico / former FEVE narrow-gauge lines (C4–C8, Adif 05xxx stations) "
                    "are present in Renfe's national GTFS feed under Núcleo de Asturias (prefix 20T) "
                    "and are cleanly tagged by gauge."
                ),
                "total_unique_stations": len(all_served_stop_ids),
                "excluded_bus_replacement_trips": excluded_bus_trips,
                "excluded_spillover_routes": len(spillover_excluded),
            },
            "routes": route_summaries,
        }

    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, separators=(",", ":"))

    size_kb = os.path.getsize(output_path) / 1024.0
    print(f"\nExported {output_path} ({size_kb:.1f} KB)")
    print(f"Networks detected: {ordered_networks}")
    print(f"Total unique stations served: {len(all_served_stop_ids)}")
    print(f"\n{'Line':5s} {'Network':30s} {'Stops':5s} {'Day':4s} {'Pk TPH':7s} {'Off TPH':7s} {'Corridor'}")
    for r in route_summaries:
        print(
            f"{r['short_name']:5s} {r['network']:30s} {r['stop_count']:5d} "
            f"{r['daily_trips']:4d} {r['peak_tph']:7.2f} {r['offpeak_tph']:7.2f} {r['long_name']}"
        )


def find_default_zip() -> str:
    zips = sorted(glob.glob("*.zip"))
    if zips:
        return zips[0]
    raise FileNotFoundError("No .zip GTFS archive found in current directory. Pass --zip <path>.")


def export_asturias_schedule_ref(zf: zipfile.ZipFile, out_path: str):
    """
    Export a compact Asturias static timetable lookup keyed by train_code
    (the service-date-invariant suffix of Renfe trip_id, e.g. '2054L22359C3' -> '22359C3')
    so scripts/collect.py can compute delay_sec = predicted_time - scheduled_time
    when Renfe's GTFS-RT feed provides arrival.time / departure.time without explicit delay.
    """
    trips_meta = {}
    for t in open_clean_csv(zf, "trips.txt"):
        rid = t["route_id"]
        if not rid.startswith("20T"):
            continue
        tid = t["trip_id"]
        sid = t["service_id"]
        # Strip leading service_id (e.g. '2054L') to obtain train_code ('22359C3')
        train_code = tid[len(sid):] if tid.startswith(sid) else re.sub(r"^20\d+[LMXJVSD]", "", tid)
        if train_code:
            trips_meta[tid] = (train_code, rid)

    route_votes = defaultdict(Counter)
    arr_votes = defaultdict(Counter)
    dep_votes = defaultdict(Counter)

    for tid, (train_code, rid) in trips_meta.items():
        route_votes[train_code][rid] += 1

    with zf.open("stop_times.txt") as raw:
        text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
        reader = csv.reader(text)
        headers = [h.strip() for h in next(reader)]
        i_tid = headers.index("trip_id")
        i_arr = headers.index("arrival_time")
        i_dep = headers.index("departure_time")
        i_sid = headers.index("stop_id")
        for row in reader:
            if not row:
                continue
            tid = row[i_tid].strip()
            meta = trips_meta.get(tid)
            if not meta:
                continue
            train_code = meta[0]
            sid = row[i_sid].strip()
            arr_t = row[i_arr].strip()
            dep_t = row[i_dep].strip()
            if arr_t:
                arr_votes[(train_code, sid)][arr_t] += 1
            if dep_t:
                dep_votes[(train_code, sid)][dep_t] += 1

    trains = {}
    for train_code, rcounts in sorted(route_votes.items()):
        trains[train_code] = {
            "route_id": rcounts.most_common(1)[0][0],
            "stops": {},
        }

    all_keys = set(arr_votes.keys()) | set(dep_votes.keys())
    for train_code, sid in sorted(all_keys):
        arr_t = arr_votes[(train_code, sid)].most_common(1)[0][0] if arr_votes[(train_code, sid)] else ""
        dep_t = dep_votes[(train_code, sid)].most_common(1)[0][0] if dep_votes[(train_code, sid)] else ""
        # Compact representation: store single string when arrival == departure, else [arr, dep]
        trains[train_code]["stops"][sid] = arr_t if arr_t == dep_t else [arr_t, dep_t]

    ref_payload = {
        "timezone": "Europe/Madrid",
        "train_count": len(trains),
        "trains": trains,
    }
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(ref_payload, fh, ensure_ascii=False, separators=(",", ":"))

    ref_kb = os.path.getsize(out_path) / 1024.0
    print(f"Exported Asturias schedule reference: {out_path} ({ref_kb:.1f} KB, {len(trains)} train codes)")


def main():
    parser = argparse.ArgumentParser(description="Preprocess Renfe GTFS zip for Asturias dashboard.")
    parser.add_argument("--zip", dest="zip_path", help="Path to Renfe GTFS zip archive.")
    parser.add_argument("--out", dest="output_path", default="summary.json", help="Output JSON path.")
    parser.add_argument("--label", dest="source_label", default=None, help="Optional display name for source zip.")
    parser.add_argument(
        "--schedule-ref",
        dest="schedule_ref",
        default="data/ref/asturias_schedule.json",
        help="Output path for lightweight Asturias static timetable lookup (set empty to skip).",
    )
    args = parser.parse_args()

    zip_path = args.zip_path or find_default_zip()
    process_gtfs(zip_path, args.output_path, source_label=args.source_label)
    if args.schedule_ref:
        with zipfile.ZipFile(zip_path, "r") as zf:
            export_asturias_schedule_ref(zf, args.schedule_ref)


if __name__ == "__main__":
    main()
