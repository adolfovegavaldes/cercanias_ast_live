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
    liveRows: [],
    liveLineFilter: "all",
    liveWeatherVar: "precip_mm", // 'precip_mm' | 'temp_c'
    liveCorrView: "regimes", // 'regimes' | 'scatter'
  };

  let freqChart = null;
  let timelineChart = null;
  let corrChart = null;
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
    mapLegend: document.getElementById("map-legend"),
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
    liveSection: document.getElementById("live-section"),
    liveLineFilter: document.getElementById("live-line-filter"),
    liveStatusPill: document.getElementById("live-status-pill"),
    weatherStrip: document.getElementById("weather-strip"),
    liveKpiMean: document.getElementById("live-kpi-mean"),
    liveKpiMeanSub: document.getElementById("live-kpi-mean-sub"),
    liveKpiMedian: document.getElementById("live-kpi-median"),
    liveKpiMedianSub: document.getElementById("live-kpi-median-sub"),
    liveKpiDelayedPct: document.getElementById("live-kpi-delayed-pct"),
    liveKpiDelayedSub: document.getElementById("live-kpi-delayed-sub"),
    liveKpiCorr: document.getElementById("live-kpi-corr"),
    liveKpiCorrSub: document.getElementById("live-kpi-corr-sub"),
    timelineSubtitle: document.getElementById("timeline-subtitle"),
    timelineCanvas: document.getElementById("delay-weather-timeline"),
    corrSubtitle: document.getElementById("corr-subtitle"),
    corrCanvas: document.getElementById("delay-weather-corr"),
    liveCorrFootnote: document.getElementById("live-corr-footnote"),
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

  function buildStationTooltipHtml(stop, extraLabel = "") {
    const pills = (stop.lineEntries || [])
      .map(
        (le) =>
          `<span class="tooltip-pill" style="background:${le.color};color:${contrastInk(le.color)}">${escapeHtml(le.short_name)}</span>`
      )
      .join("");
    const suffix = extraLabel ? ` · ${escapeHtml(extraLabel)}` : "";
    return `<span>${escapeHtml(stop.name)}${suffix}</span>${pills ? `<span class="tooltip-line-pills">${pills}</span>` : ""}`;
  }

  function renderMapLegend(visibleRoutes, selected) {
    if (!dom.mapLegend) return;
    if (!visibleRoutes.length) {
      dom.mapLegend.classList.add("hidden");
      return;
    }
    dom.mapLegend.classList.remove("hidden");

    const chips = visibleRoutes
      .map((r) => {
        const isSel = selected && r.route_id === selected.route_id;
        const cls = selected ? (isSel ? "legend-chip active" : "legend-chip dimmed") : "legend-chip";
        return `<button type="button" class="${cls}" data-legend-route="${escapeHtml(r.route_id)}" style="background:${r.color};color:${contrastInk(r.color)}" title="${escapeHtml(r.long_name)}">${escapeHtml(r.short_name)}</button>`;
      })
      .join("");

    dom.mapLegend.innerHTML = `${chips}<span class="legend-hub"><span class="legend-hub-dot"></span>Multi-line interchange</span>`;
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

    renderMapLegend(visibleRoutes, selected);

    // 1. Color-coded corridor polylines (dimmed softly when another line is selected)
    visibleRoutes.forEach((route) => {
      const coords =
        route.shape && route.shape.length > 1
          ? route.shape
          : route.stops.map((s) => [s.lat, s.lon]);
      if (coords.length < 2) return;

      if (!selected) {
        L.polyline(coords, {
          color: "#ffffff",
          weight: 4.5,
          opacity: 0.72,
          interactive: false,
        }).addTo(bgLinesLayer);
      }

      const line = L.polyline(coords, {
        color: route.color,
        weight: selected ? 2 : 2.8,
        opacity: selected ? 0.18 : 0.78,
        interactive: true,
      });
      line.on("click", () => toggleRouteSelection(route.route_id));
      line.bindTooltip(
        `<span class="tooltip-pill" style="background:${route.color};color:${contrastInk(route.color)}">${escapeHtml(route.short_name)}</span> ${escapeHtml(route.long_name)}`,
        {
          sticky: true,
          className: "station-tooltip",
        }
      );
      line.addTo(bgLinesLayer);
    });

    // 2. Deduplicated stations color-coded by serviced line(s)
    const uniqueStops = new Map();
    visibleRoutes.forEach((route) => {
      route.stops.forEach((stop) => {
        if (!uniqueStops.has(stop.stop_id)) {
          uniqueStops.set(stop.stop_id, {
            ...stop,
            lineEntries: [{ route_id: route.route_id, short_name: route.short_name, color: route.color }],
          });
        } else {
          const entry = uniqueStops.get(stop.stop_id);
          if (!entry.lineEntries.some((le) => le.short_name === route.short_name)) {
            entry.lineEntries.push({
              route_id: route.route_id,
              short_name: route.short_name,
              color: route.color,
            });
          }
        }
      });
    });

    uniqueStops.forEach((stop) => {
      const isHub = stop.lineEntries.length > 1;
      const primaryColor = stop.lineEntries[0].color;
      const marker = L.circleMarker([stop.lat, stop.lon], {
        radius: isHub ? 5.2 : 3.8,
        color: isHub ? "#0f172a" : "#1f2937",
        weight: isHub ? 2 : 1,
        fillColor: isHub ? "#ffffff" : primaryColor,
        fillOpacity: selected ? 0.22 : 0.95,
        opacity: selected ? 0.25 : 0.9,
      });
      if (!isHub) {
        marker.on("click", () => toggleRouteSelection(stop.lineEntries[0].route_id));
      }
      marker.bindTooltip(
        buildStationTooltipHtml(stop, isHub ? "Interchange" : ""),
        { direction: "top", offset: [0, -5], className: "station-tooltip" }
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
        L.polyline(coords, {
          color: "#ffffff",
          weight: 7.5,
          opacity: 0.92,
          interactive: false,
        }).addTo(highlightLayer);

        L.polyline(coords, {
          color: selected.color,
          weight: 4.2,
          opacity: 0.98,
          interactive: false,
        }).addTo(highlightLayer);
      }

      const boundsPoints = [];
      selected.stops.forEach((stop, idx) => {
        const isTerminus = idx === 0 || idx === selected.stops.length - 1;
        const stopMeta = uniqueStops.get(stop.stop_id) || {
          ...stop,
          lineEntries: [{ short_name: selected.short_name, color: selected.color }],
        };
        const isHub = stopMeta.lineEntries.length > 1;
        const marker = L.circleMarker([stop.lat, stop.lon], {
          radius: isTerminus ? 6.5 : isHub ? 5.8 : 4.8,
          color: "#0f172a",
          weight: isTerminus || isHub ? 2 : 1.3,
          fillColor: isHub && !isTerminus ? "#ffffff" : selected.color,
          fillOpacity: 1,
        });
        marker.bindTooltip(
          buildStationTooltipHtml(stopMeta, isTerminus ? "Terminus" : ""),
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
        "Lines and stations color-coded by corridor · Click any line, station, or legend badge to isolate";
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
    dom.metaDatePill.textContent = `Static Timetable: ${cal.weekday || "Weekday"} (${repDate})`;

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

    if (dom.mapLegend) {
      dom.mapLegend.addEventListener("click", (e) => {
        const chip = e.target.closest("button[data-legend-route]");
        if (!chip) return;
        toggleRouteSelection(chip.dataset.legendRoute);
      });
    }

    // Live telemetry controls
    if (dom.liveLineFilter) {
      dom.liveLineFilter.addEventListener("change", () => {
        state.liveLineFilter = dom.liveLineFilter.value;
        renderLiveSection();
      });
    }

    document.querySelectorAll("button[data-weather-var]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextVar = btn.dataset.weatherVar;
        if (nextVar === state.liveWeatherVar) return;
        state.liveWeatherVar = nextVar;
        document.querySelectorAll("button[data-weather-var]").forEach((b) => {
          const active = b === btn;
          b.classList.toggle("active", active);
          b.setAttribute("aria-pressed", active ? "true" : "false");
        });
        renderLiveSection();
      });
    });

    document.querySelectorAll("button[data-corr-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextView = btn.dataset.corrView;
        if (nextView === state.liveCorrView) return;
        state.liveCorrView = nextView;
        document.querySelectorAll("button[data-corr-view]").forEach((b) => {
          const active = b === btn;
          b.classList.toggle("active", active);
          b.setAttribute("aria-pressed", active ? "true" : "false");
        });
        renderLiveSection();
      });
    });
  }

  /* ------------------------------------------------------------------------
     Live Observed Delays & Weather Telemetry (./data/delays.csv)
     ------------------------------------------------------------------------ */

  function extractLineCodeFromLive(row) {
    const src = row.route_id || row.trip_id || "";
    const m = src.match(/(C\d+[a-z]?)$/);
    return m ? m[1] : "Other";
  }

  function parseCsvNumber(raw) {
    if (raw === undefined || raw === null) return null;
    const trimmed = String(raw).trim();
    if (!trimmed || trimmed.toLowerCase() === "nan" || trimmed.toLowerCase() === "none") {
      return null;
    }
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }

  function parseDelaysCsv(csvText) {
    const lines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) return [];
    const headers = lines[0].split(",").map((h) => h.trim());
    const idx = {};
    headers.forEach((h, i) => {
      idx[h] = i;
    });

    const parsed = [];
    for (let i = 1; i < lines.length; i += 1) {
      const cols = lines[i].split(",");
      if (cols.length < headers.length) continue;
      const arrSec = parseCsvNumber(cols[idx.arrival_delay_sec]);
      const depSec = parseCsvNumber(cols[idx.departure_delay_sec]);
      const delaySec = arrSec !== null ? arrSec : depSec;
      const row = {
        captured_at_utc: (cols[idx.captured_at_utc] || "").trim(),
        trip_id: (cols[idx.trip_id] || "").trim(),
        route_id: (cols[idx.route_id] || "").trim(),
        stop_id: (cols[idx.stop_id] || "").trim(),
        delay_sec: delaySec,
        delay_min: delaySec !== null ? delaySec / 60 : null,
        weather_city: (cols[idx.weather_city] || "").trim(),
        precip_mm: parseCsvNumber(cols[idx.precip_mm]),
        temp_c: parseCsvNumber(cols[idx.temp_c]),
      };
      row.line = extractLineCodeFromLive(row);
      parsed.push(row);
    }
    return parsed;
  }

  function calcPearsonR(xs, ys) {
    if (xs.length < 3 || xs.length !== ys.length) return null;
    const n = xs.length;
    const meanX = xs.reduce((a, b) => a + b, 0) / n;
    const meanY = ys.reduce((a, b) => a + b, 0) / n;
    let num = 0;
    let denX = 0;
    let denY = 0;
    for (let i = 0; i < n; i += 1) {
      const dx = xs[i] - meanX;
      const dy = ys[i] - meanY;
      num += dx * dy;
      denX += dx * dx;
      denY += dy * dy;
    }
    if (denX === 0 || denY === 0) return null;
    return num / Math.sqrt(denX * denY);
  }

  function formatShortUtc(isoStr) {
    if (!isoStr) return "";
    // '2026-12-21T21:03:03Z' -> 'Dec 21 21:03'
    const dt = new Date(isoStr);
    if (Number.isNaN(dt.getTime())) return isoStr.slice(5, 16).replace("T", " ");
    return dt.toLocaleString("en-GB", {
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: "UTC",
    });
  }

  function populateLiveLineOptions(rows) {
    if (!dom.liveLineFilter) return;
    const lines = [...new Set(rows.map((r) => r.line).filter((l) => l && l !== "Other"))].sort(
      (a, b) => a.localeCompare(b, "es", { numeric: true })
    );
    dom.liveLineFilter.innerHTML =
      '<option value="all">All Asturias Lines</option>' +
      lines.map((l) => `<option value="${escapeHtml(l)}">Line ${escapeHtml(l)}</option>`).join("");
  }

  function renderWeatherStrip(allRows) {
    if (!dom.weatherStrip || !allRows.length) return;
    const timestamps = [...new Set(allRows.map((r) => r.captured_at_utc))].sort();
    const latestTs = timestamps[timestamps.length - 1];
    const latestRows = allRows.filter((r) => r.captured_at_utc === latestTs);

    const targetCities = ["Oviedo", "Gijón", "Avilés"];
    const cityHtml = targetCities
      .map((city) => {
        const match =
          latestRows.find((r) => r.weather_city === city) ||
          [...allRows].reverse().find((r) => r.weather_city === city);
        const precip = match ? match.precip_mm : null;
        const temp = match ? match.temp_c : null;
        let condLabel = "No reading";
        let condClass = "dry";
        if (precip !== null) {
          if (precip === 0) {
            condLabel = "Dry";
            condClass = "dry";
          } else if (precip <= 0.5) {
            condLabel = "Light rain";
            condClass = "light";
          } else {
            condLabel = "Rain";
            condClass = "wet";
          }
        }
        return `
          <div class="weather-card">
            <div class="weather-city-meta">
              <span class="weather-city-name">${escapeHtml(city)}</span>
              <span class="weather-condition-tag">
                <span class="weather-dot ${condClass}"></span>${condLabel}
              </span>
            </div>
            <div class="weather-readings tabular">
              <span class="weather-temp">${temp !== null ? `${temp.toFixed(1)}°C` : "—"}</span>
              <span class="weather-precip ${precip === 0 ? "dry" : ""}">
                ${precip !== null ? `${precip.toFixed(1)} mm` : "—"}
              </span>
            </div>
          </div>
        `;
      })
      .join("");

    dom.weatherStrip.innerHTML = cityHtml;
  }

  function renderLiveTimelineChart(validRows) {
    if (!dom.timelineCanvas) return;
    const weatherKey = state.liveWeatherVar;
    const isRain = weatherKey === "precip_mm";
    const weatherLabel = isRain ? "Precipitation (mm)" : "Temperature (°C)";
    const weatherColor = isRain ? "rgba(56, 189, 248, 0.55)" : "rgba(245, 158, 11, 0.55)";
    const weatherBorder = isRain ? "#0284c7" : "#d97706";

    // Group by snapshot timestamp
    const byTs = new Map();
    validRows.forEach((r) => {
      if (!byTs.has(r.captured_at_utc)) byTs.set(r.captured_at_utc, []);
      byTs.get(r.captured_at_utc).push(r);
    });
    const sortedTs = [...byTs.keys()].sort();

    let labels = [];
    let meanDelays = [];
    let meanWeather = [];
    let counts = [];
    let chartType = "bar";

    if (sortedTs.length <= 1) {
      // Single-snapshot mode: compare Oviedo, Gijón, and Avilés side by side
      const cities = ["Avilés", "Oviedo", "Gijón"].filter((c) =>
        validRows.some((r) => r.weather_city === c)
      );
      dom.timelineSubtitle.textContent = `Current snapshot by city (${formatShortUtc(sortedTs[0])} UTC) · Transitions to timeline once ≥2 snapshots accumulate`;
      cities.forEach((city) => {
        const subset = validRows.filter((r) => r.weather_city === city);
        const wVals = subset.map((r) => r[weatherKey]).filter((v) => v !== null);
        labels.push(city);
        meanDelays.push(
          Number((subset.reduce((a, r) => a + r.delay_min, 0) / subset.length).toFixed(2))
        );
        meanWeather.push(
          wVals.length ? Number((wVals.reduce((a, v) => a + v, 0) / wVals.length).toFixed(2)) : null
        );
        counts.push(subset.length);
      });
    } else {
      // Multi-snapshot timeline mode (cap to latest 48 snapshots for visual legibility)
      const recentTs = sortedTs.slice(-48);
      dom.timelineSubtitle.textContent = `Snapshot mean delay (min) vs. ${weatherLabel.toLowerCase()} across ${recentTs.length} snapshots (UTC)`;
      recentTs.forEach((ts) => {
        const subset = byTs.get(ts);
        const wVals = subset.map((r) => r[weatherKey]).filter((v) => v !== null);
        labels.push(formatShortUtc(ts));
        meanDelays.push(
          Number((subset.reduce((a, r) => a + r.delay_min, 0) / subset.length).toFixed(2))
        );
        meanWeather.push(
          wVals.length ? Number((wVals.reduce((a, v) => a + v, 0) / wVals.length).toFixed(2)) : null
        );
        counts.push(subset.length);
      });
    }

    const datasets =
      sortedTs.length <= 1
        ? [
            {
              type: "bar",
              label: "Mean Delay (min)",
              data: meanDelays,
              yAxisID: "yDelay",
              backgroundColor: "rgba(15, 23, 42, 0.84)",
              borderColor: "#0f172a",
              borderWidth: 1,
              borderRadius: 5,
              barPercentage: 0.55,
            },
            {
              type: "bar",
              label: weatherLabel,
              data: meanWeather,
              yAxisID: "yWeather",
              backgroundColor: weatherColor,
              borderColor: weatherBorder,
              borderWidth: 1,
              borderRadius: 5,
              barPercentage: 0.55,
            },
          ]
        : [
            {
              type: "bar",
              label: weatherLabel,
              data: meanWeather,
              yAxisID: "yWeather",
              backgroundColor: weatherColor,
              borderColor: weatherBorder,
              borderWidth: 1,
              borderRadius: 4,
              order: 2,
            },
            {
              type: "line",
              label: "Mean Delay (min)",
              data: meanDelays,
              yAxisID: "yDelay",
              borderColor: "#0f172a",
              backgroundColor: "#0f172a",
              borderWidth: 2.2,
              pointRadius: 3,
              pointHoverRadius: 5,
              tension: 0.25,
              order: 1,
            },
          ];

    if (timelineChart) timelineChart.destroy();
    timelineChart = new Chart(dom.timelineCanvas.getContext("2d"), {
      type: chartType,
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: {
            position: "bottom",
            labels: { boxWidth: 12, font: { family: "Inter, sans-serif", size: 11 } },
          },
          tooltip: {
            backgroundColor: "rgba(17, 24, 39, 0.94)",
            padding: 10,
            cornerRadius: 6,
            callbacks: {
              afterTitle: (items) => `Observations: n=${counts[items[0].dataIndex]}`,
            },
          },
        },
        scales: {
          x: {
            grid: { display: false },
            ticks: { color: "#4b5563", font: { family: "Inter, sans-serif", size: 11 }, maxRotation: 35 },
          },
          yDelay: {
            type: "linear",
            position: "left",
            beginAtZero: true,
            grid: { color: "#f1f5f9" },
            title: {
              display: true,
              text: "Mean delay (min)",
              color: "#111827",
              font: { family: "Inter, sans-serif", size: 11, weight: "600" },
            },
            ticks: { color: "#4b5563", font: { size: 11 } },
          },
          yWeather: {
            type: "linear",
            position: "right",
            beginAtZero: isRain,
            grid: { drawOnChartArea: false },
            title: {
              display: true,
              text: weatherLabel,
              color: weatherBorder,
              font: { family: "Inter, sans-serif", size: 11, weight: "600" },
            },
            ticks: { color: weatherBorder, font: { size: 11 } },
          },
        },
      },
    });
  }

  function renderLiveCorrChart(validRows) {
    if (!dom.corrCanvas) return;
    const paired = validRows.filter((r) => r.precip_mm !== null && r.delay_min !== null);

    if (corrChart) corrChart.destroy();

    if (state.liveCorrView === "scatter") {
      dom.corrSubtitle.textContent =
        "Each point is one train stop observation (precipitation mm vs. observed delay min)";
      const points = paired.map((r) => ({
        x: r.precip_mm,
        y: Number(r.delay_min.toFixed(2)),
        meta: `${r.line} · ${r.weather_city} · ${formatShortUtc(r.captured_at_utc)}`,
      }));

      corrChart = new Chart(dom.corrCanvas.getContext("2d"), {
        type: "scatter",
        data: {
          datasets: [
            {
              label: "Train observations",
              data: points,
              backgroundColor: "rgba(2, 132, 199, 0.58)",
              borderColor: "#0369a1",
              borderWidth: 1,
              pointRadius: 4.5,
              pointHoverRadius: 6.5,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              backgroundColor: "rgba(17, 24, 39, 0.94)",
              padding: 10,
              cornerRadius: 6,
              callbacks: {
                label: (ctx) => {
                  const pt = ctx.raw;
                  return `${pt.meta}: ${pt.y} min delay at ${pt.x} mm rain`;
                },
              },
            },
          },
          scales: {
            x: {
              beginAtZero: true,
              grid: { color: "#f1f5f9" },
              title: {
                display: true,
                text: "Precipitation (mm)",
                color: "#4b5563",
                font: { family: "Inter, sans-serif", size: 11, weight: "600" },
              },
            },
            y: {
              grid: { color: "#f1f5f9" },
              title: {
                display: true,
                text: "Observed delay (min)",
                color: "#4b5563",
                font: { family: "Inter, sans-serif", size: 11, weight: "600" },
              },
            },
          },
        },
      });
    } else {
      dom.corrSubtitle.textContent =
        "Mean observed delay (min) grouped by precipitation intensity";
      const buckets = [
        { label: "Dry (0 mm)", filter: (p) => p === 0, color: "#94a3b8" },
        { label: "Light Rain (0.1–0.5 mm)", filter: (p) => p > 0 && p <= 0.5, color: "#38bdf8" },
        { label: "Moderate / Heavy (>0.5 mm)", filter: (p) => p > 0.5, color: "#0284c7" },
      ];

      const bucketStats = buckets.map((b) => {
        const subset = paired.filter((r) => b.filter(r.precip_mm));
        const mean = subset.length
          ? Number((subset.reduce((acc, r) => acc + r.delay_min, 0) / subset.length).toFixed(2))
          : 0;
        return { ...b, count: subset.length, mean };
      });

      corrChart = new Chart(dom.corrCanvas.getContext("2d"), {
        type: "bar",
        data: {
          labels: bucketStats.map((b) => `${b.label} (n=${b.count})`),
          datasets: [
            {
              label: "Mean Delay (min)",
              data: bucketStats.map((b) => (b.count > 0 ? b.mean : null)),
              backgroundColor: bucketStats.map((b) => b.color),
              borderRadius: 6,
              barPercentage: 0.58,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              backgroundColor: "rgba(17, 24, 39, 0.94)",
              padding: 10,
              cornerRadius: 6,
              callbacks: {
                label: (ctx) => {
                  const st = bucketStats[ctx.dataIndex];
                  if (!st.count) return "No observations recorded in this regime yet";
                  return ` Mean delay: ${st.mean.toFixed(1)} min (n=${st.count} observations)`;
                },
              },
            },
          },
          scales: {
            x: {
              grid: { display: false },
              ticks: { color: "#4b5563", font: { family: "Inter, sans-serif", size: 11 } },
            },
            y: {
              beginAtZero: true,
              grid: { color: "#f1f5f9" },
              title: {
                display: true,
                text: "Mean observed delay (min)",
                color: "#4b5563",
                font: { family: "Inter, sans-serif", size: 11, weight: "600" },
              },
            },
          },
        },
      });
    }
  }

  function renderLiveSection() {
    if (!dom.liveSection || !state.liveRows.length) return;

    const scoped =
      state.liveLineFilter === "all"
        ? state.liveRows
        : state.liveRows.filter((r) => r.line === state.liveLineFilter);
    const valid = scoped.filter((r) => r.delay_min !== null);

    const uniqueSnapshots = new Set(state.liveRows.map((r) => r.captured_at_utc));
    const latestTs = [...uniqueSnapshots].sort().pop();
    dom.liveStatusPill.textContent = `${valid.length} delay obs · ${uniqueSnapshots.size} ${uniqueSnapshots.size === 1 ? "snapshot" : "snapshots"} · Latest ${formatShortUtc(latestTs)} UTC`;

    renderWeatherStrip(state.liveRows);

    if (!valid.length) {
      dom.liveKpiMean.textContent = "—";
      dom.liveKpiMedian.textContent = "—";
      dom.liveKpiDelayedPct.textContent = "—";
      dom.liveKpiCorr.textContent = "—";
      return;
    }

    const delaysMin = valid.map((r) => r.delay_min);
    const meanMin = delaysMin.reduce((a, b) => a + b, 0) / delaysMin.length;
    const medianMin = calcMedian(delaysMin);
    const delayedCount = valid.filter((r) => r.delay_sec > 180).length;
    const delayedPct = (delayedCount / valid.length) * 100;

    dom.liveKpiMean.textContent = `${meanMin.toFixed(1)} min`;
    dom.liveKpiMeanSub.textContent = `Based on ${valid.length} train stop observations`;
    dom.liveKpiMedian.textContent = `${medianMin.toFixed(1)} min`;
    dom.liveKpiDelayedPct.textContent = `${delayedPct.toFixed(0)}%`;
    dom.liveKpiDelayedSub.textContent = `${delayedCount} of ${valid.length} obs exceeded 3 min`;

    const paired = valid.filter((r) => r.precip_mm !== null);
    const rVal = calcPearsonR(
      paired.map((r) => r.precip_mm),
      paired.map((r) => r.delay_min)
    );

    if (rVal !== null) {
      dom.liveKpiCorr.textContent = `${rVal >= 0 ? "+" : ""}${rVal.toFixed(2)}`;
      dom.liveKpiCorrSub.textContent = `Pearson r (n=${paired.length} paired obs)`;
    } else {
      dom.liveKpiCorr.textContent = "n/a";
      dom.liveKpiCorrSub.textContent = "Needs both dry & wet variation";
    }

    renderLiveTimelineChart(valid);
    renderLiveCorrChart(valid);

    dom.liveCorrFootnote.textContent =
      uniqueSnapshots.size < 10
        ? `Exploratory view based on ${uniqueSnapshots.size} snapshot${uniqueSnapshots.size === 1 ? "" : "s"} (${paired.length} paired observations). Statistical confidence improves automatically as multi-day dry and wet snapshots accumulate via GitHub Actions.`
        : `Computed across ${uniqueSnapshots.size} snapshots (${paired.length} paired train-weather observations). Correlation reflects observational association, not causation.`;
  }

  async function loadLiveTelemetry() {
    if (!dom.liveSection) return;
    try {
      const resp = await fetch("./data/delays.csv", { cache: "no-store" });
      if (!resp.ok) return;
      const csvText = await resp.text();
      const rows = parseDelaysCsv(csvText);
      if (!rows.length) return;

      state.liveRows = rows;
      populateLiveLineOptions(rows);
      dom.liveSection.classList.remove("hidden");
      renderLiveSection();
    } catch (_err) {
      // Gracefully keep live section hidden if delays.csv is absent
    }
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
      loadLiveTelemetry();
    } catch (err) {
      showLoadError(err);
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
