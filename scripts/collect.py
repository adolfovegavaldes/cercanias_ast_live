#!/usr/bin/env python3
"""
Renfe Cercanías Asturias Real-Time Delay (GTFS-RT) & Open-Meteo Weather Collector.

Fetches Renfe GTFS-RT Trip Updates from GTFS_RT_URL (supporting both JSON and
Protocol Buffers), fetches current precipitation and temperature for Oviedo,
Gijón, and Avilés via Open-Meteo, filters to Asturias, computes delays from
either explicit delay fields or predicted arrival/departure Unix timestamps
compared against data/ref/asturias_schedule.json, and appends deduplicated
rows to data/delays.csv.

Transient network/API failures are logged to data/errors.log and exit cleanly
without modifying or corrupting data/delays.csv.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pandas as pd
import requests

try:
    from google.transit import gtfs_realtime_pb2
except ImportError:
    gtfs_realtime_pb2 = None

# ---------------------------------------------------------------------------
# Paths & Configuration
# ---------------------------------------------------------------------------

REPO_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = REPO_ROOT / "data"
REF_DIR = DATA_DIR / "ref"
DELAYS_CSV = DATA_DIR / "delays.csv"
ERRORS_LOG = DATA_DIR / "errors.log"
SCHEDULE_REF_JSON = REF_DIR / "asturias_schedule.json"
SUMMARY_JSON = REPO_ROOT / "summary.json"

CSV_COLUMNS = [
    "captured_at_utc",
    "trip_id",
    "route_id",
    "stop_id",
    "arrival_delay_sec",
    "departure_delay_sec",
    "weather_city",
    "precip_mm",
    "temp_c",
]

# Asturias bounding box (used when reference stops.txt is present)
ASTURIAS_BBOX = {
    "lat_min": 42.85,
    "lat_max": 43.70,
    "lon_min": -7.25,
    "lon_max": -4.50,
}

# Configurable Asturias fallback filters (override via environment variables)
DEFAULT_ROUTE_PREFIXES = ("20T", "20_")
DEFAULT_TRIP_PREFIXES = ("20",)

# Regex patterns for Renfe Asturias trip_id structure (e.g. '2054L22359C3', '2054L70489C5a')
TRAIN_CODE_RE = re.compile(r"^20\d+[LMXJVSD](.+)$")
LINE_SUFFIX_RE = re.compile(r"(C\d+[a-z]?)$")

# Open-Meteo target cities in Asturias
WEATHER_CITIES = [
    {"name": "Oviedo", "lat": 43.3619, "lon": -5.8494},
    {"name": "Gijón", "lat": 43.5322, "lon": -5.6611},
    {"name": "Avilés", "lat": 43.5547, "lon": -5.9248},
]

OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast"
REQUEST_TIMEOUT_SEC = 25
MAX_PLAUSIBLE_DELAY_SEC = 6 * 3600  # Sanity bound (6 hours) when matching schedule times


# ---------------------------------------------------------------------------
# Logging & Helpers
# ---------------------------------------------------------------------------


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log_error(message: str, dry_run: bool = False) -> None:
    """Append a timestamped error entry to data/errors.log (and print to stderr)."""
    line = f"[{utc_now_iso()}] {message}"
    print(line, file=sys.stderr)
    if dry_run:
        return
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with ERRORS_LOG.open("a", encoding="utf-8") as fh:
        fh.write(line + "\n")


def parse_csv_env(var_name: str, default: tuple[str, ...]) -> tuple[str, ...]:
    raw = os.environ.get(var_name, "").strip()
    if not raw:
        return default
    return tuple(item.strip() for item in raw.split(",") if item.strip())


def safe_int(val: Any) -> int | None:
    if val is None or val == "":
        return None
    try:
        return int(val)
    except (ValueError, TypeError):
        return None


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def extract_train_code(trip_id: str) -> str:
    """Strip Renfe's daily service prefix (e.g., '2054L22359C3' -> '22359C3')."""
    m = TRAIN_CODE_RE.match(trip_id)
    return m.group(1) if m else ""


def infer_route_id_from_trip(trip_id: str) -> str:
    """Infer a fallback Asturias route_id like '20_C3' from trip_id suffix if missing."""
    if not trip_id.startswith("20"):
        return ""
    m = LINE_SUFFIX_RE.search(trip_id)
    return f"20_{m.group(1)}" if m else ""


def compute_delay_from_schedule(
    predicted_epoch: int | None,
    scheduled_hms: str | None,
    tz: ZoneInfo,
) -> int | None:
    """
    Compute delay in seconds as (predicted_epoch - scheduled_epoch), evaluating
    scheduled_hms ('HH:MM:SS', supporting >= 24:00:00) on the surrounding local
    dates in Europe/Madrid to handle midnight wraparound cleanly.
    """
    if predicted_epoch is None or not scheduled_hms:
        return None
    try:
        h, m, s = (int(part) for part in scheduled_hms.split(":"))
    except (ValueError, AttributeError):
        return None

    pred_local = datetime.fromtimestamp(predicted_epoch, tz=tz)
    base_date = pred_local.date()
    offset = timedelta(hours=h, minutes=m, seconds=s)

    best_diff: int | None = None
    for day_delta in (-1, 0, 1):
        d = base_date + timedelta(days=day_delta)
        midnight = datetime(d.year, d.month, d.day, 0, 0, 0, tzinfo=tz)
        sched_dt = midnight + offset
        diff = int(round(predicted_epoch - sched_dt.timestamp()))
        if best_diff is None or abs(diff) < abs(best_diff):
            best_diff = diff

    if best_diff is None or abs(best_diff) > MAX_PLAUSIBLE_DELAY_SEC:
        return None
    return best_diff


# ---------------------------------------------------------------------------
# Asturias Reference Data Loader
# ---------------------------------------------------------------------------


def load_asturias_reference() -> dict[str, Any]:
    """
    Load Asturias station IDs, coordinates, and static timetable lookup.

    Priority:
      1. data/ref/stops.txt and data/ref/trips.txt (if placed by the user)
      2. data/ref/asturias_schedule.json (compact timetable & route lookup)
      3. Repo root summary.json (verified Asturias stop_ids & coords)
      4. Configurable env vars (ASTURIAS_STOP_IDS, ASTURIAS_ROUTE_PREFIXES, ASTURIAS_TRIP_PREFIXES)
    """
    stop_coords: dict[str, tuple[float, float]] = {}
    asturias_stop_ids: set[str] = set()
    asturias_trip_ids: set[str] = set()
    trip_to_route: dict[str, str] = {}
    schedule_trains: dict[str, dict[str, Any]] = {}
    schedule_tz = ZoneInfo("Europe/Madrid")
    sources_used: list[str] = []

    # 1a. Optional data/ref/stops.txt
    ref_stops = REF_DIR / "stops.txt"
    if ref_stops.is_file():
        with ref_stops.open("r", encoding="utf-8-sig", newline="") as fh:
            reader = csv.reader(fh)
            headers = [h.strip() for h in next(reader, [])]
            if {"stop_id", "stop_lat", "stop_lon"}.issubset(headers):
                i_id = headers.index("stop_id")
                i_lat = headers.index("stop_lat")
                i_lon = headers.index("stop_lon")
                for row in reader:
                    if len(row) <= max(i_id, i_lat, i_lon):
                        continue
                    sid = row[i_id].strip()
                    try:
                        lat = float(row[i_lat].strip())
                        lon = float(row[i_lon].strip())
                    except ValueError:
                        continue
                    if (
                        ASTURIAS_BBOX["lat_min"] <= lat <= ASTURIAS_BBOX["lat_max"]
                        and ASTURIAS_BBOX["lon_min"] <= lon <= ASTURIAS_BBOX["lon_max"]
                    ):
                        asturias_stop_ids.add(sid)
                        stop_coords[sid] = (lat, lon)
        sources_used.append("data/ref/stops.txt")

    # 1b. Optional data/ref/trips.txt
    ref_trips = REF_DIR / "trips.txt"
    route_prefixes = parse_csv_env("ASTURIAS_ROUTE_PREFIXES", DEFAULT_ROUTE_PREFIXES)
    if ref_trips.is_file():
        with ref_trips.open("r", encoding="utf-8-sig", newline="") as fh:
            reader = csv.reader(fh)
            headers = [h.strip() for h in next(reader, [])]
            if {"trip_id", "route_id"}.issubset(headers):
                i_tid = headers.index("trip_id")
                i_rid = headers.index("route_id")
                for row in reader:
                    if len(row) <= max(i_tid, i_rid):
                        continue
                    tid = row[i_tid].strip()
                    rid = row[i_rid].strip()
                    trip_to_route[tid] = rid
                    if any(rid.startswith(p) for p in route_prefixes):
                        asturias_trip_ids.add(tid)
        sources_used.append("data/ref/trips.txt")

    # 2. Optional data/ref/asturias_schedule.json (compact train_code -> route & stop times)
    if SCHEDULE_REF_JSON.is_file():
        try:
            sched_payload = json.loads(SCHEDULE_REF_JSON.read_text(encoding="utf-8"))
            schedule_trains = sched_payload.get("trains", {})
            tz_name = sched_payload.get("timezone")
            if tz_name:
                schedule_tz = ZoneInfo(tz_name)
            if schedule_trains:
                sources_used.append("data/ref/asturias_schedule.json")
        except Exception:
            pass

    # 3. Optional repo summary.json (supplies verified Asturias stop_ids & coords)
    if not asturias_stop_ids and SUMMARY_JSON.is_file():
        try:
            payload = json.loads(SUMMARY_JSON.read_text(encoding="utf-8"))
            for route in payload.get("routes", []):
                for stop in route.get("stops", []):
                    sid = str(stop.get("stop_id", "")).strip()
                    lat = stop.get("lat")
                    lon = stop.get("lon")
                    if sid and lat is not None and lon is not None:
                        asturias_stop_ids.add(sid)
                        stop_coords[sid] = (float(lat), float(lon))
            if asturias_stop_ids:
                sources_used.append("summary.json")
        except Exception:
            pass

    # 4. Optional explicit stop ID list via env var
    env_stops = parse_csv_env("ASTURIAS_STOP_IDS", ())
    if env_stops:
        asturias_stop_ids.update(env_stops)
        sources_used.append("env:ASTURIAS_STOP_IDS")

    trip_prefixes = parse_csv_env("ASTURIAS_TRIP_PREFIXES", DEFAULT_TRIP_PREFIXES)

    return {
        "stop_ids": asturias_stop_ids,
        "stop_coords": stop_coords,
        "trip_ids": asturias_trip_ids,
        "trip_to_route": trip_to_route,
        "schedule_trains": schedule_trains,
        "schedule_tz": schedule_tz,
        "route_prefixes": route_prefixes,
        "trip_prefixes": trip_prefixes,
        "sources": sources_used,
    }


def nearest_weather_city(
    stop_id: str, stop_coords: dict[str, tuple[float, float]]
) -> str:
    """Map a stop_id to the closest of Oviedo, Gijón, or Avilés (defaults to Oviedo)."""
    coords = stop_coords.get(stop_id)
    if not coords:
        return WEATHER_CITIES[0]["name"]  # Oviedo (central Asturias)
    lat, lon = coords
    best_city = min(
        WEATHER_CITIES,
        key=lambda c: haversine_km(lat, lon, c["lat"], c["lon"]),
    )
    return best_city["name"]


# ---------------------------------------------------------------------------
# Open-Meteo Weather Fetcher
# ---------------------------------------------------------------------------


def fetch_weather(dry_run: bool = False) -> dict[str, dict[str, float | None]]:
    """
    Fetch current precipitation (mm) and temperature (°C) for Oviedo, Gijón, and Avilés
    using Open-Meteo (free, no API key required).
    """
    results: dict[str, dict[str, float | None]] = {
        c["name"]: {"precip_mm": None, "temp_c": None} for c in WEATHER_CITIES
    }

    params = {
        "latitude": ",".join(str(c["lat"]) for c in WEATHER_CITIES),
        "longitude": ",".join(str(c["lon"]) for c in WEATHER_CITIES),
        "current": "precipitation,temperature_2m",
        "timezone": "UTC",
    }

    try:
        resp = requests.get(OPEN_METEO_URL, params=params, timeout=REQUEST_TIMEOUT_SEC)
        if resp.status_code != 200:
            log_error(
                f"Open-Meteo returned HTTP {resp.status_code}; weather fields will be blank.",
                dry_run=dry_run,
            )
            return results

        data = resp.json()
        entries = data if isinstance(data, list) else [data]
        for city, entry in zip(WEATHER_CITIES, entries):
            current = entry.get("current", {}) if isinstance(entry, dict) else {}
            precip = current.get("precipitation")
            temp = current.get("temperature_2m")
            results[city["name"]] = {
                "precip_mm": float(precip) if precip is not None else None,
                "temp_c": float(temp) if temp is not None else None,
            }
    except Exception as exc:
        log_error(
            f"Open-Meteo request failed ({exc}); weather fields will be blank.",
            dry_run=dry_run,
        )

    return results


# ---------------------------------------------------------------------------
# GTFS-RT Fetcher & Dual Parser (JSON + Protocol Buffers)
# ---------------------------------------------------------------------------


def _get_ci(obj: dict[str, Any], *keys: str) -> Any:
    """Return the first matching key from a dict (supports snake_case and camelCase)."""
    for k in keys:
        if k in obj and obj[k] is not None:
            return obj[k]
    return None


def parse_gtfs_rt_json(payload: dict[str, Any]) -> tuple[str, list[dict[str, Any]]]:
    """Parse a GTFS-RT Trip Updates JSON feed (supports both snake_case and camelCase)."""
    header = _get_ci(payload, "header") or {}
    raw_ts = safe_int(_get_ci(header, "timestamp"))
    if raw_ts is not None and raw_ts > 0:
        try:
            captured_at = datetime.fromtimestamp(raw_ts, tz=timezone.utc).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            )
        except OSError:
            captured_at = utc_now_iso()
    else:
        captured_at = utc_now_iso()

    entities = _get_ci(payload, "entity", "entities") or []
    records: list[dict[str, Any]] = []

    for ent in entities:
        if not isinstance(ent, dict):
            continue
        tu = _get_ci(ent, "trip_update", "tripUpdate")
        if not isinstance(tu, dict):
            continue

        trip = _get_ci(tu, "trip") or {}
        trip_id = str(_get_ci(trip, "trip_id", "tripId") or "").strip()
        route_id = str(_get_ci(trip, "route_id", "routeId") or "").strip()
        trip_delay = safe_int(_get_ci(tu, "delay"))

        stus = _get_ci(tu, "stop_time_update", "stopTimeUpdate") or []
        if stus:
            for stu in stus:
                if not isinstance(stu, dict):
                    continue
                stop_id = str(_get_ci(stu, "stop_id", "stopId") or "").strip()
                arr = _get_ci(stu, "arrival") or {}
                dep = _get_ci(stu, "departure") or {}
                arr_delay = safe_int(_get_ci(arr, "delay")) if isinstance(arr, dict) else None
                dep_delay = safe_int(_get_ci(dep, "delay")) if isinstance(dep, dict) else None
                arr_time = safe_int(_get_ci(arr, "time")) if isinstance(arr, dict) else None
                dep_time = safe_int(_get_ci(dep, "time")) if isinstance(dep, dict) else None

                if arr_delay is None and dep_delay is None and arr_time is None and dep_time is None and trip_delay is not None:
                    arr_delay = trip_delay
                    dep_delay = trip_delay

                records.append(
                    {
                        "trip_id": trip_id,
                        "route_id": route_id,
                        "stop_id": stop_id,
                        "arrival_delay_sec": arr_delay,
                        "departure_delay_sec": dep_delay,
                        "arrival_time": arr_time,
                        "departure_time": dep_time,
                    }
                )
        elif trip_id or trip_delay is not None:
            records.append(
                {
                    "trip_id": trip_id,
                    "route_id": route_id,
                    "stop_id": "",
                    "arrival_delay_sec": trip_delay,
                    "departure_delay_sec": trip_delay,
                    "arrival_time": None,
                    "departure_time": None,
                }
            )

    return captured_at, records


def parse_gtfs_rt_protobuf(raw_bytes: bytes) -> tuple[str, list[dict[str, Any]]]:
    """Parse a GTFS-RT Trip Updates Protocol Buffer feed using gtfs-realtime-bindings."""
    if gtfs_realtime_pb2 is None:
        raise RuntimeError(
            "gtfs-realtime-bindings is required to parse Protocol Buffer feeds. "
            "Install it with: pip install gtfs-realtime-bindings"
        )

    feed = gtfs_realtime_pb2.FeedMessage()
    feed.ParseFromString(raw_bytes)

    ts_int = int(feed.header.timestamp) if feed.header.HasField("timestamp") else 0
    captured_at = (
        datetime.fromtimestamp(ts_int, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        if ts_int > 0
        else utc_now_iso()
    )

    records: list[dict[str, Any]] = []
    for ent in feed.entity:
        if not ent.HasField("trip_update"):
            continue
        tu = ent.trip_update
        trip_id = (tu.trip.trip_id or "").strip() if tu.HasField("trip") else ""
        route_id = (tu.trip.route_id or "").strip() if tu.HasField("trip") else ""
        trip_delay = int(tu.delay) if tu.HasField("delay") else None

        if len(tu.stop_time_update) > 0:
            for stu in tu.stop_time_update:
                stop_id = (stu.stop_id or "").strip()
                arr_delay = (
                    int(stu.arrival.delay)
                    if stu.HasField("arrival") and stu.arrival.HasField("delay")
                    else None
                )
                dep_delay = (
                    int(stu.departure.delay)
                    if stu.HasField("departure") and stu.departure.HasField("delay")
                    else None
                )
                arr_time = (
                    int(stu.arrival.time)
                    if stu.HasField("arrival") and stu.arrival.HasField("time")
                    else None
                )
                dep_time = (
                    int(stu.departure.time)
                    if stu.HasField("departure") and stu.departure.HasField("time")
                    else None
                )
                if arr_delay is None and dep_delay is None and arr_time is None and dep_time is None and trip_delay is not None:
                    arr_delay = trip_delay
                    dep_delay = trip_delay
                records.append(
                    {
                        "trip_id": trip_id,
                        "route_id": route_id,
                        "stop_id": stop_id,
                        "arrival_delay_sec": arr_delay,
                        "departure_delay_sec": dep_delay,
                        "arrival_time": arr_time,
                        "departure_time": dep_time,
                    }
                )
        elif trip_id or trip_delay is not None:
            records.append(
                {
                    "trip_id": trip_id,
                    "route_id": route_id,
                    "stop_id": "",
                    "arrival_delay_sec": trip_delay,
                    "departure_delay_sec": trip_delay,
                    "arrival_time": None,
                    "departure_time": None,
                }
            )

    return captured_at, records


def fetch_and_parse_gtfs_rt(url: str) -> tuple[str, str, list[dict[str, Any]]]:
    """
    Download GTFS-RT Trip Updates and automatically decode JSON or Protocol Buffers
    based on Content-Type header and payload sniffing.
    """
    headers = {"User-Agent": "AsturiasRailDelayCollector/1.0"}
    resp = requests.get(url, headers=headers, timeout=REQUEST_TIMEOUT_SEC)

    if resp.status_code != 200:
        raise RuntimeError(f"GTFS-RT endpoint returned HTTP {resp.status_code}")

    raw_bytes = resp.content
    if not raw_bytes or not raw_bytes.strip():
        raise RuntimeError("GTFS-RT endpoint returned an empty payload")

    content_type = resp.headers.get("Content-Type", "").lower()
    stripped = raw_bytes.lstrip()
    looks_json = (
        "json" in content_type
        or url.lower().split("?")[0].endswith(".json")
        or stripped.startswith((b"{", b"["))
    )

    if looks_json:
        try:
            payload = json.loads(raw_bytes.decode("utf-8-sig"))
            if not isinstance(payload, dict):
                raise ValueError("JSON root is not an object")
            captured_at, records = parse_gtfs_rt_json(payload)
            return "json", captured_at, records
        except Exception as json_exc:
            try:
                captured_at, records = parse_gtfs_rt_protobuf(raw_bytes)
                return "protobuf", captured_at, records
            except Exception:
                raise RuntimeError(f"Failed to parse GTFS-RT JSON payload: {json_exc}") from json_exc

    try:
        captured_at, records = parse_gtfs_rt_protobuf(raw_bytes)
        return "protobuf", captured_at, records
    except Exception as pb_exc:
        try:
            payload = json.loads(raw_bytes.decode("utf-8-sig"))
            captured_at, records = parse_gtfs_rt_json(payload)
            return "json", captured_at, records
        except Exception:
            raise RuntimeError(f"Failed to parse GTFS-RT Protobuf payload: {pb_exc}") from pb_exc


# ---------------------------------------------------------------------------
# Asturias Filtering & Schedule-Based Enrichment
# ---------------------------------------------------------------------------


def enrich_record(rec: dict[str, Any], ref: dict[str, Any]) -> None:
    """
    Fill missing route_id and derive arrival_delay_sec / departure_delay_sec from
    predicted arrival.time / departure.time using data/ref/asturias_schedule.json.
    """
    trip_id = rec["trip_id"]
    stop_id = rec["stop_id"]
    train_code = extract_train_code(trip_id)
    sched_entry = ref["schedule_trains"].get(train_code) if train_code else None

    # 1. Enrich missing route_id
    if not rec["route_id"]:
        if trip_id in ref["trip_to_route"]:
            rec["route_id"] = ref["trip_to_route"][trip_id]
        elif sched_entry and sched_entry.get("route_id"):
            rec["route_id"] = sched_entry["route_id"]
        else:
            rec["route_id"] = infer_route_id_from_trip(trip_id)

    # 2. Compute delay from predicted Unix timestamp vs scheduled local timetable
    if sched_entry and stop_id:
        stop_sched = sched_entry.get("stops", {}).get(stop_id)
        if stop_sched:
            if isinstance(stop_sched, list):
                sched_arr = stop_sched[0] if len(stop_sched) > 0 else None
                sched_dep = stop_sched[1] if len(stop_sched) > 1 else sched_arr
            else:
                sched_arr = stop_sched
                sched_dep = stop_sched

            if rec["arrival_delay_sec"] is None and rec.get("arrival_time") is not None:
                rec["arrival_delay_sec"] = compute_delay_from_schedule(
                    rec["arrival_time"], sched_arr, ref["schedule_tz"]
                )
            if rec["departure_delay_sec"] is None and rec.get("departure_time") is not None:
                rec["departure_delay_sec"] = compute_delay_from_schedule(
                    rec["departure_time"], sched_dep, ref["schedule_tz"]
                )


def is_asturias_record(rec: dict[str, Any], ref: dict[str, Any]) -> bool:
    """Determine whether a trip/stop update belongs to Cercanías Asturias."""
    trip_id = rec["trip_id"]
    route_id = rec["route_id"]
    stop_id = rec["stop_id"]

    if stop_id and ref["stop_ids"] and stop_id in ref["stop_ids"]:
        return True

    if trip_id and ref["trip_ids"] and trip_id in ref["trip_ids"]:
        return True

    if route_id and any(route_id.startswith(p) for p in ref["route_prefixes"]):
        return True

    if trip_id and any(trip_id.startswith(p) for p in ref["trip_prefixes"]):
        return True

    return False


# ---------------------------------------------------------------------------
# Idempotent CSV Persistence
# ---------------------------------------------------------------------------


def append_deduplicated(rows: list[dict[str, Any]]) -> tuple[int, int]:
    """
    Append normalized rows to data/delays.csv, deduplicating on
    (captured_at_utc, trip_id, stop_id) both within the batch and against
    existing records. Writes atomically via a temporary file to prevent corruption.

    Returns (new_rows_added, total_rows_in_csv).
    """
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    new_df = pd.DataFrame(rows, columns=CSV_COLUMNS)

    for col in ("captured_at_utc", "trip_id", "route_id", "stop_id"):
        new_df[col] = new_df[col].fillna("").astype(str)
    for col in ("arrival_delay_sec", "departure_delay_sec"):
        new_df[col] = pd.to_numeric(new_df[col], errors="coerce").astype("Int64")

    new_df = new_df.drop_duplicates(subset=["captured_at_utc", "trip_id", "stop_id"], keep="last")

    if DELAYS_CSV.is_file() and DELAYS_CSV.stat().st_size > 0:
        existing_df = pd.read_csv(
            DELAYS_CSV,
            dtype={
                "captured_at_utc": str,
                "trip_id": str,
                "route_id": str,
                "stop_id": str,
                "weather_city": str,
            },
            keep_default_na=True,
        )
        for col in ("captured_at_utc", "trip_id", "route_id", "stop_id"):
            if col in existing_df.columns:
                existing_df[col] = existing_df[col].fillna("").astype(str)
        for col in ("arrival_delay_sec", "departure_delay_sec"):
            if col in existing_df.columns:
                existing_df[col] = pd.to_numeric(existing_df[col], errors="coerce").astype("Int64")

        before_count = len(existing_df)
        combined = pd.concat([existing_df, new_df], ignore_index=True)
        combined = combined.drop_duplicates(
            subset=["captured_at_utc", "trip_id", "stop_id"], keep="first"
        )
        added = len(combined) - before_count
    else:
        combined = new_df
        added = len(combined)

    tmp_path = DELAYS_CSV.with_suffix(".csv.tmp")
    combined.to_csv(tmp_path, index=False, columns=CSV_COLUMNS)
    tmp_path.replace(DELAYS_CSV)

    return added, len(combined)


# ---------------------------------------------------------------------------
# Main Entrypoint
# ---------------------------------------------------------------------------


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Collect Renfe Asturias GTFS-RT delays paired with Open-Meteo weather."
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Fetch and inspect live feed without writing to data/delays.csv or data/errors.log.",
    )
    parser.add_argument(
        "--no-filter",
        action="store_true",
        help="Disable Asturias filtering (useful during initial dry-run inspection of raw feed IDs).",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=10,
        help="Number of rows to preview in --dry-run mode (default: 10).",
    )
    args = parser.parse_args()

    gtfs_rt_url = os.environ.get("GTFS_RT_URL", "").strip()
    if not gtfs_rt_url:
        log_error("Environment variable GTFS_RT_URL is not set; skipping run.", dry_run=args.dry_run)
        return 0

    disable_filter = args.no_filter or os.environ.get("DISABLE_ASTURIAS_FILTER", "").strip().lower() in (
        "1",
        "true",
        "yes",
    )

    # 1. Fetch GTFS-RT feed (exit cleanly on failure without touching CSV)
    try:
        feed_format, captured_at, raw_records = fetch_and_parse_gtfs_rt(gtfs_rt_url)
    except Exception as exc:
        log_error(f"GTFS-RT fetch/parse failed: {exc}", dry_run=args.dry_run)
        return 0

    if not raw_records:
        log_error(
            f"GTFS-RT feed ({feed_format}, timestamp={captured_at}) contained 0 trip updates; skipping append.",
            dry_run=args.dry_run,
        )
        return 0

    # 2. Load Asturias reference data, apply filter, and enrich route_id + schedule-derived delays
    ref = load_asturias_reference()
    if disable_filter:
        matched = raw_records
    else:
        matched = [r for r in raw_records if is_asturias_record(r, ref)]

    for rec in matched:
        enrich_record(rec, ref)

    # 3. Fetch Open-Meteo weather for Oviedo, Gijón, and Avilés
    weather = fetch_weather(dry_run=args.dry_run)

    # 4. Pair each matched update with nearest Asturias city weather
    normalized_rows: list[dict[str, Any]] = []
    for rec in matched:
        city = nearest_weather_city(rec["stop_id"], ref["stop_coords"])
        w = weather.get(city, {"precip_mm": None, "temp_c": None})
        normalized_rows.append(
            {
                "captured_at_utc": captured_at,
                "trip_id": rec["trip_id"],
                "route_id": rec["route_id"],
                "stop_id": rec["stop_id"],
                "arrival_delay_sec": rec["arrival_delay_sec"],
                "departure_delay_sec": rec["departure_delay_sec"],
                "weather_city": city,
                "precip_mm": w["precip_mm"],
                "temp_c": w["temp_c"],
            }
        )

    # 5. Dry-run preview OR idempotent append to data/delays.csv
    if args.dry_run:
        computed_count = sum(
            1 for r in normalized_rows
            if r["arrival_delay_sec"] is not None or r["departure_delay_sec"] is not None
        )
        print(f"Feed format     : {feed_format}")
        print(f"Captured at UTC : {captured_at}")
        print(f"Total raw rows  : {len(raw_records)}")
        print(f"Matched rows    : {len(normalized_rows)} (filter={'OFF' if disable_filter else 'Asturias'}, with delay={computed_count})")
        print(f"Filter sources  : {', '.join(ref['sources']) or 'prefixes only'} | route_prefixes={ref['route_prefixes']} | trip_prefixes={ref['trip_prefixes']}")
        print(f"Weather snapshot: {json.dumps(weather, ensure_ascii=False)}")
        preview_df = pd.DataFrame(normalized_rows[: args.limit], columns=CSV_COLUMNS)
        for col in ("arrival_delay_sec", "departure_delay_sec"):
            preview_df[col] = pd.to_numeric(preview_df[col], errors="coerce").astype("Int64")
        print(f"\n--- First {min(args.limit, len(normalized_rows))} rows ---")
        if preview_df.empty:
            print("(0 rows matched Asturias filter — re-run with --no-filter to inspect raw feed IDs)")
        else:
            print(preview_df.to_string(index=False))
        return 0

    if not normalized_rows:
        log_error(
            f"Feed parsed ({len(raw_records)} raw rows) but 0 rows matched Asturias filter "
            f"(sources={ref['sources']}, route_prefixes={ref['route_prefixes']}). "
            "Run with --dry-run --no-filter to inspect live IDs.",
            dry_run=False,
        )
        return 0

    added, total = append_deduplicated(normalized_rows)
    print(
        f"[{captured_at}] format={feed_format} raw={len(raw_records)} "
        f"matched={len(normalized_rows)} added={added} total_csv={total}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
