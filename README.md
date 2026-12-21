# Asturias Rail Frequency & Coverage Explorer + Real-Time Delay Collector

**Live Dashboard (GitHub Pages):** https://adolfovegavaldes.github.io/cercanias_ast_live/

This repository combines two complementary pieces of transit analytics for **Renfe Cercanías Asturias** (Broad Gauge `C1–C3` and Ancho Métrico / former FEVE `C4–C8`):

1. **Interactive Static Schedule Dashboard** (`index.html`, `styles.css`, `app.js`, `summary.json`) — Ready to host on GitHub Pages to explore scheduled weekday frequencies, headways, and station coverage across Asturias.
2. **Automated GTFS-RT Delay & Weather Pipeline** (`scripts/collect.py`, `.github/workflows/collect_delays.yml`) — Captures Renfe real-time trip updates paired with current precipitation and temperature for **Oviedo**, **Gijón**, and **Avilés** via [Open-Meteo](https://open-meteo.com/) every 30 minutes via GitHub Actions.

---

## 1. Local Dashboard Preview

Because browsers block `fetch('./summary.json')` over `file://`, serve the repository root locally:

```bash
python -m http.server 8000
```

Then open `http://localhost:8000`.

To regenerate `summary.json` from a newer Renfe static GTFS zip:

```bash
python preprocess_gtfs.py --zip path/to/fomento_transit.zip
```

---

## 2. Real-Time Delay & Weather Pipeline

### Install dependencies

```bash
pip install -r requirements.txt
```

### Run a local test snapshot first

Before enabling scheduled commits, run a **dry-run** against your live Renfe GTFS-RT Trip Updates URL to inspect the feed format and first 10 rows without writing to `data/delays.csv`:

**macOS / Linux (bash/zsh):**
```bash
GTFS_RT_URL="https://gtfsrt.renfe.com/trip_updates.json" python scripts/collect.py --dry-run --limit 10
```

**Windows (PowerShell):**
```powershell
$env:GTFS_RT_URL="https://gtfsrt.renfe.com/trip_updates.json"; python scripts/collect.py --dry-run --limit 10
```

If 0 rows match the Asturias filter on your first run, pass `--no-filter` during the dry-run to inspect the raw `trip_id`, `route_id`, and `stop_id` patterns:

```bash
GTFS_RT_URL="https://gtfsrt.renfe.com/trip_updates.json" python scripts/collect.py --dry-run --no-filter --limit 10
```

Once verified, run a single live snapshot that writes to `data/delays.csv`:

```bash
GTFS_RT_URL="https://gtfsrt.renfe.com/trip_updates.json" python scripts/collect.py
```

### Refining the Asturias filter

`scripts/collect.py` automatically detects Asturias updates using (in priority order):
1. Static GTFS reference files placed in `data/ref/stops.txt` (filtered to lat `42.85–43.70`, lon `-7.25 to -4.50`) and/or `data/ref/trips.txt`.
2. Station IDs and coordinates from `summary.json` (used both for Asturias filtering and nearest-city weather matching across Oviedo, Gijón, and Avilés).
3. Configurable environment variables:
   - `ASTURIAS_ROUTE_PREFIXES` (default: `20T,20_`)
   - `ASTURIAS_TRIP_PREFIXES` (default: `20`)
   - `ASTURIAS_STOP_IDS` (optional comma-separated station ID list)

---

## 3. GitHub Actions Automation Setup

1. Push this repository to GitHub (do **not** commit raw GTFS `.zip` archives; they are ignored in `.gitignore`).
2. Add the GTFS-RT URL as a repository secret:
   - Open your repository on GitHub
   - Go to **Settings → Secrets and variables → Actions**
   - Under the **Secrets** tab, click **New repository secret**
   - Name: `GTFS_RT_URL`
   - Secret: your Renfe GTFS-RT Trip Updates URL (JSON or `.pb` Protocol Buffers)
3. Trigger a manual test run from **Actions → Collect Asturias Rail Delays & Weather → Run workflow**.
4. Once confirmed, the workflow will run automatically on its 30-minute schedule (`*/30 * * * *`), appending deduplicated rows to `data/delays.csv` and logging any transient upstream errors to `data/errors.log`.

---

## 4. Methodological Caveats

- **Best-effort GitHub Actions scheduling:** GitHub Actions `cron` triggers are not real-time guarantees; runs may be delayed by several minutes or skipped entirely during peak platform load. Additionally, GitHub automatically disables scheduled workflows after 60 days of repository inactivity.
- **Point-in-time poll snapshots:** Each run captures whatever delays Renfe reports at that moment (every ~30 minutes), not continuous station arrival/departure logs. Trains whose trips begin and end between polls, or brief delay spikes/recoveries between polls, will not be observed.
- **Feed timestamp, schedule-derived delays & deduplication:** Renfe's live `trip_updates.json` typically omits explicit `delay` fields and instead reports predicted Unix timestamps (`arrival.time` / `departure.time`) without `route_id`. When explicit `delay` is absent, `scripts/collect.py` computes `arrival_delay_sec` / `departure_delay_sec` as `predicted_time - scheduled_time` (in `Europe/Madrid` local time) using the compact Asturias timetable lookup in `data/ref/asturias_schedule.json` (which also populates `route_id`). Rows are deduplicated on `(captured_at_utc, trip_id, stop_id)` using the GTFS-RT header timestamp when present (falling back to UTC poll time), preventing duplicate rows if an upstream snapshot has not refreshed between runs.
- **Weather pairing:** Precipitation (`precip_mm`) and temperature (`temp_c`) come from Open-Meteo's current conditions at three reference points (Oviedo, Gijón, Avilés) matched to each stop's nearest city (defaulting to Oviedo if a stop has no coordinates), rather than trackside meteorological sensors.
- **Static vs. real-time:** The companion web dashboard reflects theoretical weekday schedules from Renfe's static GTFS feed, whereas `data/delays.csv` builds an empirical observational log over time.
