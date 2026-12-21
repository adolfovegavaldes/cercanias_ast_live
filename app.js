/* ==========================================================================
   Asturias Rail Frequency & Coverage Explorer — Interactive Controller
   ========================================================================== */

(() => {
  "use strict";

  const ASTURIAS_CENTER = [43.36, -5.85];
  const ASTURIAS_ZOOM = 10;

  const state = {
    data: null,
    timeWindow: "peak", // 'peak' | 'offpeak'
    network: "all", // 'all' | exact network string
    search: "",
    selectedRouteId: null,
    sortCol: "peak_tph",
    sortDir: "desc",
    multiNetwork: false,
  };

  let freqChart = null;
  let map = null;
  let bgLinesLayer = null;
  let bgStationsLayer = null;
  let highlightLayer = null;

  // DOM References
  const dom = {
    errorBanner: document.getElementById("error-banner"),
    errorTitle: document.getElementById("error-title"),
    errorMessage: document.getElementById("error-message"),
    dashboardContent: document.getElementById("dashboard-content"),
    metaDatePill: document.getElementById("meta-date-pill"),
    networkControlGroup: document.getElementById("network-control-group"),
    networkToggle: document.getElementById("network-toggle"),
    searchInput: document.getElementById("line-search"),
    clearSearchBtn: document.getElementById("clear-search"),
    kpiLines: document.getElementById("kpi-lines"),
    kpiLinesSub: document.getElementById("kpi-lines-sub"),
    kpiAvgTph: document.getElementById("kpi-avg-tph"),
    kpiAvgTphSub: document.getElementById("kpi-avg-tph-sub"),
    kpiMedianHeadway: document.getElementById("kpi-median-headway"),
    kpiHeadwaySub: document.getElementById("kpi-headway-sub"),
    kpiStations: document.getElementById("kpi-stations"),
    kpiStationsSub: document.getElementById("kpi-stations-sub"),
    chartSubtitle: document.getElementById("chart-subtitle"),
    clearSelectionChart: document.getElementById("clear-selection-chart"),
    chartCanvas: document.getElementById("frequency-chart"),
    chartEmpty: document.getElementById("chart-empty"),
    mapSubtitle: document.getElementById("map-subtitle"),
    resetMapBtn: document.getElementById("reset-map-btn"),
    mapOverlay: document.getElementById("map-selection-card"),
    overlayBadge: document.getElementById("overlay-badge"),
    overlayCorridor: document.getElementById("overlay-corridor"),
    overlayNetwork: document.getElementById("overlay-network"),
    overlayClose: document.getElementById("overlay-close"),
    overlayPeak: document.getElementById("overlay-peak"),
    overlayOffpeak: document.getElementById("overlay-offpeak"),
    overlayHeadway: document.getElementById("overlay-headway"),
    overlayStops: document.getElementById("overlay-stops"),
    tableRowCount: document.getElementById("table-row-count"),
    routesTbody: document.getElementById("routes-tbody"),
    tableEmpty: document.getElementById("table-empty"),
    methodSource: document.getElementById("method-source"),
    methodBbox: document.getElementById("method-bbox"),
    methodFeve: document.getElementById("method-feve"),
  };

  /* ------------------------------------------------------------------------
     Utility Helpers
     ------------------------------------------------------------------------ */

  function getActiveTph(route) {
    return state.timeWindow === "peak" ? route.peak_tph : route.offpeak_tph;
  }

  function calcHeadway(tph) {
    if (!tph || tph <= 0) return null;
    return 60 / tph;
  }

  function calcMedian(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0
      ? sorted[mid]
      : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function contrastInk(hexColor) {
    const clean = (hexColor || "#334155").replace("#", "");
    const r = parseInt(clean.substring(0, 2), 16) || 0;
    const g = parseInt(clean.substring(2, 4), 16) || 0;
    const b = parseInt(clean.substring(4, 6), 16) || 0;
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return luminance > 0.64 ? "#111827" : "#ffffff";
  }

  function hexToRgba(hexColor, alpha) {
    const clean = (hexColor || "#334155").replace("#", "");
    const r = parseInt(clean.substring(0, 2), 16) || 51;
    const g = parseInt(clean.substring(2, 4), 16) || 65;
    const b = parseInt(clean.substring(4, 6), 16) || 85;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function shortNetworkLabel(network) {
    if (!network) return "";
    if (network.toLowerCase().includes("ancho métrico")) return "Ancho Métrico";
    if (network.toLowerCase().includes("cercanías")) return "Cercanías";
    return network;
  }

  function formatTph(v) {
    return typeof v === "number" ? v.toFixed(1) : "—";
  }

  function formatHeadway(tph) {
    const h = calcHeadway(tph);
    return h !== null ? `${h.toFixed(1)}` : "—";
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /* ------------------------------------------------------------------------
     Filtering & Sorting
     ------------------------------------------------------------------------ */

  function getVisibleRoutes() {
    if (!state.data) return [];
    const query = state.search.trim().toLowerCase();

    return state.data.routes.filter((route) => {
      if (state.multiNetwork && state.network !== "all" && route.network !== state.network) {
        return false;
      }
      if (!query) return true;

      const inLine = route.short_name.toLowerCase().includes(query);
      const inCorridor = route.long_name.toLowerCase().includes(query);
      const inNetwork = route.network.toLowerCase().includes(query);
      const inStops = route.stops.some((s) => s.name.toLowerCase().includes(query));
      return inLine || inCorridor || inNetwork || inStops;
    });
  }

  function getSortedRoutesForTable(routes) {
    const dir = state.sortDir === "asc" ? 1 : -1;
    return [...routes].sort((a, b) => {
      let va;
      let vb;
      if (state.sortCol === "headway") {
        va = calcHeadway(getActiveTph(a)) ?? Number.POSITIVE_INFINITY;
        vb = calcHeadway(getActiveTph(b)) ?? Number.POSITIVE_INFINITY;
      } else {
        va = a[state.sortCol];
        vb = b[state.sortCol];
      }

      if (typeof va === "string" && typeof vb === "string") {
        return va.localeCompare(vb, "es", { numeric: true }) * dir;
      }
      if (va === vb) {
        return a.short_name.localeCompare(b.short_name, "es", { numeric: true });
      }
      return (va > vb ? 1 : -1) * dir;
    });
  }

  /* ------------------------------------------------------------------------
     Leaflet Map Setup & Rendering
     ------------------------------------------------------------------------ */

  function initMap() {
    map = L.map("asturias-map", {
      center: ASTURIAS_CENTER,
      zoom: ASTURIAS_ZOOM,
      zoomControl: true,
      scrollWheelZoom: true,
    });

    // Minimalist light-gray basemap (Esri World Light Gray Canvas — no API key required)
    L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}",
      {
        attribution: "Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ",
        maxZoom: 16,
      }
    ).addTo(map);

    L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
      {
        maxZoom: 16,
        opacity: 0.85,
        interactive: false,
      }
    ).addTo(map);

    bgLinesLayer = L.layerGroup().addTo(map);
    bgStationsLayer = L.layerGroup().addTo(map);
    highlightLayer = L.layerGroup().addTo(map);
  }

  function renderMap(visibleRoutes) {
    if (!map) return;

    bgLinesLayer.clearLayers();
    bgStationsLayer.clearLayers();
    highlightLayer.clearLayers();

    const selected = visibleRoutes.find((r) => r.route_id === state.selectedRouteId) || null;
    if (state.selectedRouteId && !selected) {
      state.selectedRouteId = null;
    }

    // 1. Faint background network polylines
    visibleRoutes.forEach((route) => {
      const coords =
        route.shape && route.shape.length > 1
          ? route.shape
          : route.stops.map((s) => [s.lat, s.lon]);
      if (coords.length < 2) return;

      const line = L.polyline(coords, {
        color: selected ? "#cbd5e1" : "#94a3b8",
        weight: 2,
        opacity: selected ? 0.28 : 0.42,
        interactive: true,
      });
      line.on("click", () => toggleRouteSelection(route.route_id));
      line.bindTooltip(`${route.short_name} · ${route.long_name}`, {
        sticky: true,
        className: "station-tooltip",
      });
      line.addTo(bgLinesLayer);
    });

    // 2. Faint deduplicated stations across visible routes
    const uniqueStops = new Map();
    visibleRoutes.forEach((route) => {
      route.stops.forEach((stop) => {
        if (!uniqueStops.has(stop.stop_id)) {
          uniqueStops.set(stop.stop_id, {
            ...stop,
            lines: [route.short_name],
          });
        } else {
          const entry = uniqueStops.get(stop.stop_id);
          if (!entry.lines.includes(route.short_name)) {
            entry.lines.push(route.short_name);
          }
        }
      });
    });

    uniqueStops.forEach((stop) => {
      const marker = L.circleMarker([stop.lat, stop.lon], {
        radius: 3.3,
        color: "#64748b",
        weight: 1,
        fillColor: "#94a3b8",
        fillOpacity: selected ? 0.2 : 0.48,
        opacity: selected ? 0.25 : 0.55,
      });
      marker.bindTooltip(
        `${stop.name} (${stop.lines.join(", ")})`,
        { direction: "top", offset: [0, -4], className: "station-tooltip" }
      );
      marker.addTo(bgStationsLayer);
    });

    // 3. Highlight selected line if active
    if (selected) {
      const coords =
        selected.shape && selected.shape.length > 1
          ? selected.shape
          : selected.stops.map((s) => [s.lat, s.lon]);

      if (coords.length >= 2) {
        // White casing for high contrast against Positron tiles
        L.polyline(coords, {
          color: "#ffffff",
          weight: 7,
          opacity: 0.9,
          interactive: false,
        }).addTo(highlightLayer);

        L.polyline(coords, {
          color: selected.color,
          weight: 4,
          opacity: 0.96,
          interactive: false,
        }).addTo(highlightLayer);
      }

      const boundsPoints = [];
      selected.stops.forEach((stop, idx) => {
        const isTerminus = idx === 0 || idx === selected.stops.length - 1;
        const marker = L.circleMarker([stop.lat, stop.lon], {
          radius: isTerminus ? 6.5 : 4.8,
          color: "#111827",
          weight: isTerminus ? 2 : 1.3,
          fillColor: selected.color,
          fillOpacity: 1,
        });
        marker.bindTooltip(
          `${stop.name}${isTerminus ? " · Terminus" : ""}`,
          { direction: "top", offset: [0, -6], className: "station-tooltip" }
        );
        marker.addTo(highlightLayer);
        boundsPoints.push([stop.lat, stop.lon]);
      });

      if (boundsPoints.length >= 2) {
        map.fitBounds(boundsPoints, {
          paddingTopLeft: [36, 36],
          paddingBottomRight: [36, 120],
          maxZoom: 12,
          animate: true,
        });
      }

      // Update floating overlay card
      dom.overlayBadge.textContent = selected.short_name;
      dom.overlayBadge.style.backgroundColor = selected.color;
      dom.overlayBadge.style.color = contrastInk(selected.color);
      dom.overlayCorridor.textContent = selected.long_name;
      dom.overlayNetwork.textContent = selected.network;
      dom.overlayPeak.textContent = `${formatTph(selected.peak_tph)} tph`;
      dom.overlayOffpeak.textContent = `${formatTph(selected.offpeak_tph)} tph`;
      dom.overlayHeadway.textContent = `${formatHeadway(getActiveTph(selected))} min`;
      dom.overlayStops.textContent = `${selected.stop_count}`;
      dom.mapOverlay.classList.remove("hidden");
      dom.mapSubtitle.textContent = `Highlighting ${selected.short_name} (${selected.stop_count} stations) · Click again to reset`;
    } else {
      dom.mapOverlay.classList.add("hidden");
      dom.mapSubtitle.textContent =
        "All visible stations shown faintly · Select a line to inspect its route";
    }
  }

  function resetMapView() {
    state.selectedRouteId = null;
    updateAll();
    if (map) {
      map.setView(ASTURIAS_CENTER, ASTURIAS_ZOOM, { animate: true });
    }
  }

  /* ------------------------------------------------------------------------
     Chart.js Bar Chart Rendering
     ------------------------------------------------------------------------ */

  function renderChart(visibleRoutes) {
    const windowLabel =
      state.timeWindow === "peak"
        ? "Morning Peak (07:00–09:00)"
        : "Off-Peak (10:00–15:00)";
    dom.chartSubtitle.textContent = `Trips per hour during ${windowLabel} · Click a bar to highlight on map`;

    dom.clearSelectionChart.classList.toggle("hidden", !state.selectedRouteId);

    if (!visibleRoutes.length) {
      dom.chartCanvas.classList.add("hidden");
      dom.chartEmpty.classList.remove("hidden");
      if (freqChart) {
        freqChart.destroy();
        freqChart = null;
      }
      return;
    }

    dom.chartCanvas.classList.remove("hidden");
    dom.chartEmpty.classList.add("hidden");

    // Rank visible lines descending by active window TPH
    const ranked = [...visibleRoutes].sort((a, b) => {
      const diff = getActiveTph(b) - getActiveTph(a);
      if (diff !== 0) return diff;
      return a.short_name.localeCompare(b.short_name, "es", { numeric: true });
    });

    const labels = ranked.map((r) => r.short_name);
    const values = ranked.map((r) => getActiveTph(r));
    const hasSelection = Boolean(state.selectedRouteId);

    const bgColors = ranked.map((r) => {
      if (!hasSelection || r.route_id === state.selectedRouteId) {
        return hexToRgba(r.color, 0.88);
      }
      return hexToRgba(r.color, 0.25);
    });

    const borderColors = ranked.map((r) => {
      if (r.route_id === state.selectedRouteId) {
        return "#111827";
      }
      return hexToRgba(r.color, hasSelection ? 0.35 : 1);
    });

    const borderWidths = ranked.map((r) => (r.route_id === state.selectedRouteId ? 2 : 1));

    const maxTph = Math.max(...values, 1);
    const suggestedMax = Math.ceil(maxTph + 0.8);

    const config = {
      type: "bar",
      data: {
        labels,
        datasets: [
          {
            label: "Trips / hour",
            data: values,
            backgroundColor: bgColors,
            borderColor: borderColors,
            borderWidth: borderWidths,
            borderRadius: 5,
            barPercentage: 0.68,
            categoryPercentage: 0.82,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 240 },
        onHover: (event, elements) => {
          event.native.target.style.cursor = elements.length ? "pointer" : "default";
        },
        onClick: (_event, elements) => {
          if (!elements.length) return;
          const idx = elements[0].index;
          const clicked = ranked[idx];
          if (clicked) {
            toggleRouteSelection(clicked.route_id);
          }
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: "rgba(17, 24, 39, 0.94)",
            titleFont: { family: "Inter, sans-serif", size: 13, weight: "600" },
            bodyFont: { family: "Inter, sans-serif", size: 12 },
            padding: 11,
            cornerRadius: 6,
            displayColors: true,
            callbacks: {
              title: (items) => {
                const r = ranked[items[0].dataIndex];
                return `${r.short_name} · ${r.long_name}`;
              },
              label: (item) => {
                const r = ranked[item.dataIndex];
                const tph = getActiveTph(r);
                const hw = formatHeadway(tph);
                return ` ${formatTph(tph)} trips/hr (${hw} min headway)`;
              },
              afterLabel: (item) => {
                const r = ranked[item.dataIndex];
                return [
                  ` Peak: ${formatTph(r.peak_tph)} tph · Off-Peak: ${formatTph(r.offpeak_tph)} tph`,
                  ` ${r.stop_count} stations · ${r.network}`,
                ];
              },
            },
          },
        },
        scales: {
          x: {
            beginAtZero: true,
            suggestedMax,
            grid: {
              color: "#f1f5f9",
            },
            border: {
              color: "#e5e7eb",
            },
            ticks: {
              color: "#6b7280",
              font: { family: "Inter, sans-serif", size: 11 },
            },
            title: {
              display: true,
              text: "Scheduled trips / hour (bidirectional)",
              color: "#6b7280",
              font: { family: "Inter, sans-serif", size: 11, weight: "500" },
              padding: { top: 6 },
            },
          },
          y: {
            grid: { display: false },
            border: { display: false },
            ticks: {
              color: "#111827",
              font: { family: "Inter, sans-serif", size: 12, weight: "600" },
            },
          },
        },
      },
    };

    if (freqChart) {
      freqChart.destroy();
    }
    freqChart = new Chart(dom.chartCanvas.getContext("2d"), config);
  }

  /* ------------------------------------------------------------------------
     KPI Strip Rendering
     ------------------------------------------------------------------------ */

  function renderKpis(visibleRoutes) {
    const count = visibleRoutes.length;
    dom.kpiLines.textContent = count.toString();

    if (state.multiNetwork && count > 0) {
      const broadCount = visibleRoutes.filter((r) =>
        r.network.toLowerCase().includes("cercanías")
      ).length;
      const metricCount = count - broadCount;
      dom.kpiLinesSub.textContent = `${broadCount} Broad Gauge · ${metricCount} Ancho Métrico`;
    } else {
      dom.kpiLinesSub.textContent = count === 1 ? "1 active corridor" : `${count} active corridors`;
    }

    if (count === 0) {
      dom.kpiAvgTph.textContent = "—";
      dom.kpiMedianHeadway.textContent = "—";
      dom.kpiStations.textContent = "0";
      return;
    }

    const tphValues = visibleRoutes.map(getActiveTph);
    const simpleMean = tphValues.reduce((acc, v) => acc + v, 0) / tphValues.length;
    dom.kpiAvgTph.textContent = `${simpleMean.toFixed(2)}`;
    dom.kpiAvgTphSub.textContent = "Simple mean across visible lines";

    const headways = tphValues.map(calcHeadway).filter((h) => h !== null);
    const medianHw = calcMedian(headways);
    dom.kpiMedianHeadway.textContent = medianHw !== null ? `${medianHw.toFixed(1)} min` : "—";

    const uniqueStationIds = new Set();
    visibleRoutes.forEach((r) => r.stops.forEach((s) => uniqueStationIds.add(s.stop_id)));
    dom.kpiStations.textContent = uniqueStationIds.size.toString();
  }

  /* ------------------------------------------------------------------------
     Sortable Table Rendering
     ------------------------------------------------------------------------ */

  function renderTable(visibleRoutes) {
    const sorted = getSortedRoutesForTable(visibleRoutes);
    dom.tableRowCount.textContent = `${sorted.length} ${sorted.length === 1 ? "line" : "lines"} shown`;

    // Hide network column if single-network dataset
    document.querySelectorAll(".col-network").forEach((el) => {
      el.classList.toggle("hidden", !state.multiNetwork);
    });

    // Update header sort indicators
    document.querySelectorAll("#routes-table th.sortable").forEach((th) => {
      const col = th.dataset.sort;
      if (col === state.sortCol) {
        th.setAttribute("aria-sort", state.sortDir === "asc" ? "ascending" : "descending");
      } else {
        th.setAttribute("aria-sort", "none");
      }
    });

    if (!sorted.length) {
      dom.routesTbody.innerHTML = "";
      dom.tableEmpty.classList.remove("hidden");
      return;
    }

    dom.tableEmpty.classList.add("hidden");

    const rowsHtml = sorted
      .map((route) => {
        const isSelected = route.route_id === state.selectedRouteId;
        const activeTph = getActiveTph(route);
        const hwStr = formatHeadway(activeTph);
        const isBroad = route.network.toLowerCase().includes("cercanías");
        const peakClass = state.timeWindow === "peak" ? "active-metric-col" : "muted-metric-col";
        const offClass = state.timeWindow === "offpeak" ? "active-metric-col" : "muted-metric-col";
        const badgeStyle = `background-color:${route.color};color:${contrastInk(route.color)}`;

        return `
          <tr class="${isSelected ? "selected-row" : ""}" data-route-id="${escapeHtml(route.route_id)}" tabindex="0" aria-selected="${isSelected}">
            <td>
              <span class="line-badge" style="${badgeStyle}">${escapeHtml(route.short_name)}</span>
            </td>
            <td class="corridor-cell">${escapeHtml(route.long_name)}</td>
            <td class="col-network ${state.multiNetwork ? "" : "hidden"}">
              <span class="network-tag">
                <span class="network-dot ${isBroad ? "broad" : "metric"}"></span>
                ${escapeHtml(shortNetworkLabel(route.network))}
              </span>
            </td>
            <td class="num tabular">${route.stop_count}</td>
            <td class="num tabular ${peakClass}">${formatTph(route.peak_tph)}</td>
            <td class="num tabular ${offClass}">${formatTph(route.offpeak_tph)}</td>
            <td class="num tabular active-metric-col">${hwStr}</td>
          </tr>
        `;
      })
      .join("");

    dom.routesTbody.innerHTML = rowsHtml;
  }

  /* ------------------------------------------------------------------------
     Selection & Full UI Sync
     ------------------------------------------------------------------------ */

  function toggleRouteSelection(routeId) {
    if (state.selectedRouteId === routeId) {
      state.selectedRouteId = null;
      updateAll();
      if (map) {
        map.setView(ASTURIAS_CENTER, ASTURIAS_ZOOM, { animate: true });
      }
    } else {
      state.selectedRouteId = routeId;
      updateAll();
    }
  }

  function updateAll() {
    const visibleRoutes = getVisibleRoutes();
    renderKpis(visibleRoutes);
    renderChart(visibleRoutes);
    renderMap(visibleRoutes);
    renderTable(visibleRoutes);
  }

  /* ------------------------------------------------------------------------
     Network Toggle & Metadata Initialization
     ------------------------------------------------------------------------ */

  function setupNetworkToggle(networks) {
    state.multiNetwork = Array.isArray(networks) && networks.length > 1;
    if (!state.multiNetwork) {
      dom.networkControlGroup.classList.add("hidden");
      return;
    }

    dom.networkControlGroup.classList.remove("hidden");
    const buttons = [
      { value: "all", label: "All Networks" },
      ...networks.map((net) => ({
        value: net,
        label: shortNetworkLabel(net),
      })),
    ];

    dom.networkToggle.innerHTML = buttons
      .map(
        (btn, idx) => `
          <button
            type="button"
            class="seg-btn ${idx === 0 ? "active" : ""}"
            data-network="${escapeHtml(btn.value)}"
            aria-pressed="${idx === 0 ? "true" : "false"}"
          >
            ${escapeHtml(btn.label)}
          </button>
        `
      )
      .join("");

    dom.networkToggle.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-network]");
      if (!btn) return;
      state.network = btn.dataset.network;
      dom.networkToggle.querySelectorAll("button").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("active", active);
        b.setAttribute("aria-pressed", active ? "true" : "false");
      });
      updateAll();
    });
  }

  function populateMetadata(meta) {
    if (!meta) return;

    const cal = meta.calendar || {};
    const repDate = cal.representative_date || "Weekday";
    dom.metaDatePill.textContent = `Schedule: ${cal.weekday || "Weekday"} (${repDate})`;

    dom.methodSource.innerHTML =
      `Figures come from Renfe&rsquo;s static GTFS feed (<code>${escapeHtml(meta.source_zip || "GTFS")}</code>, ` +
      `representative ${escapeHtml(cal.weekday || "Monday")} <strong>${escapeHtml(repDate)}</strong> ` +
      `from <code>${escapeHtml(cal.source_file || "calendar.txt")}</code>). ` +
      `All values reflect theoretical scheduled timetables—not real-time punctuality, delays, or cancellations. ` +
      `${cal.note ? escapeHtml(cal.note) : ""}`;

    const bb = meta.bounding_box;
    if (bb) {
      dom.methodBbox.innerHTML =
        `Stops are filtered to Asturias via a geographic bounding box ` +
        `(lat <code>${bb.lat_min}</code> to <code>${bb.lat_max}</code>, ` +
        `lon <code>${bb.lon_min}</code> to <code>${bb.lon_max}</code>), retaining routes with &ge;50% of served stops ` +
        `inside Asturias (excluding ${meta.excluded_spillover_routes ?? 0} neighboring spillover directional routes ` +
        `and ${meta.excluded_bus_replacement_trips ?? 0} late-evening rail-replacement bus trips). ` +
        `Line C7&rsquo;s corridor name was corrected from Renfe&rsquo;s GTFS label to its verified scheduled termini (Oviedo – San Esteban).`;
    }

    if (meta.feve_included) {
      dom.methodFeve.innerHTML =
        `<strong>Included.</strong> ${escapeHtml(
          meta.feve_note ||
            "Both Cercanías (Broad Gauge) and Ancho Métrico / former FEVE (Narrow Gauge) lines are present in the source GTFS file and tagged by network gauge."
        )}`;
    } else {
      dom.methodFeve.innerHTML =
        `<strong>Excluded / Not present.</strong> Only Cercanías (Broad Gauge) lines could be reliably identified in the source GTFS archive; the network comparison toggle is hidden accordingly.`;
    }
  }

  /* ------------------------------------------------------------------------
     Event Bindings
     ------------------------------------------------------------------------ */

  function bindEvents() {
    // Time window segmented toggle
    document.querySelectorAll("button[data-window]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextWin = btn.dataset.window;
        if (nextWin === state.timeWindow) return;
        state.timeWindow = nextWin;

        document.querySelectorAll("button[data-window]").forEach((b) => {
          const active = b === btn;
          b.classList.toggle("active", active);
          b.setAttribute("aria-pressed", active ? "true" : "false");
        });

        // Keep table sort synced if user was sorting by active TPH column
        if (state.sortCol === "peak_tph" || state.sortCol === "offpeak_tph") {
          state.sortCol = nextWin === "peak" ? "peak_tph" : "offpeak_tph";
        }
        updateAll();
      });
    });

    // Search filter
    dom.searchInput.addEventListener("input", () => {
      state.search = dom.searchInput.value;
      dom.clearSearchBtn.classList.toggle("hidden", !state.search);
      updateAll();
    });

    dom.clearSearchBtn.addEventListener("click", () => {
      state.search = "";
      dom.searchInput.value = "";
      dom.clearSearchBtn.classList.add("hidden");
      dom.searchInput.focus();
      updateAll();
    });

    // Table sorting
    document.querySelectorAll("#routes-table th.sortable").forEach((th) => {
      th.addEventListener("click", () => {
        const col = th.dataset.sort;
        if (state.sortCol === col) {
          state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
        } else {
          state.sortCol = col;
          state.sortDir = col === "short_name" || col === "long_name" || col === "network" || col === "headway" ? "asc" : "desc";
        }
        renderTable(getVisibleRoutes());
      });
    });

    // Table row click / keyboard selection
    dom.routesTbody.addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-route-id]");
      if (!tr) return;
      toggleRouteSelection(tr.dataset.routeId);
    });

    dom.routesTbody.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const tr = e.target.closest("tr[data-route-id]");
      if (!tr) return;
      e.preventDefault();
      toggleRouteSelection(tr.dataset.routeId);
    });

    // Reset / clear buttons
    dom.clearSelectionChart.addEventListener("click", resetMapView);
    dom.resetMapBtn.addEventListener("click", resetMapView);
    dom.overlayClose.addEventListener("click", resetMapView);
  }

  /* ------------------------------------------------------------------------
     Bootstrap
     ------------------------------------------------------------------------ */

  function showLoadError(err) {
    dom.errorBanner.classList.remove("hidden");
    dom.dashboardContent.classList.add("hidden");
    dom.metaDatePill.textContent = "Data unavailable";

    if (window.location.protocol === "file:") {
      dom.errorTitle.innerHTML = "Opened directly via <code>file://</code>";
      dom.errorMessage.innerHTML =
        "Your browser blocks loading <code>./summary.json</code> over the <code>file://</code> protocol for security reasons. Start a local static server in this folder to run the dashboard.";
    } else {
      dom.errorTitle.innerHTML = "Could not load <code>./summary.json</code>";
      dom.errorMessage.textContent = `Request failed (${err.message}). Make sure summary.json exists in the same directory as index.html.`;
    }
  }

  async function init() {
    bindEvents();

    try {
      const response = await fetch("./summary.json", { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      const data = await response.json();
      if (!data || !Array.isArray(data.routes)) {
        throw new Error("Invalid summary.json structure");
      }

      state.data = data;

      // Derive distinct networks present in the routes themselves
      const distinctNetworks =
        data.metadata && Array.isArray(data.metadata.networks) && data.metadata.networks.length
          ? data.metadata.networks
          : [...new Set(data.routes.map((r) => r.network).filter(Boolean))];

      setupNetworkToggle(distinctNetworks);
      populateMetadata(data.metadata);
      initMap();
      updateAll();
    } catch (err) {
      showLoadError(err);
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
