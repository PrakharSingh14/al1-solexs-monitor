(() => {
  "use strict";

  const MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
  ];

  const state = {
    coverage: null,
    flaresData: null,
    flaresByDate: new Map(),
    daysByCompact: new Map(),
    crawledMonths: new Set(),
    cache1m: new Map(),
    cache1s: new Map(),
    cacheGoes: new Map(),
    currentDate: null, // YYYYMMDD
    spanDays: 1,
    detector: "SDD2",
    cadence: "1m",
    yScale: "log",
    showGti: true,
    showGoes: true,
    showFlareMarkers: true,
    zoomRange: null, // [startMs, endMs] in UTC epoch ms, or null for full range
    fullRange: null, // [fullStartMs, fullEndMs]
    goesFullRangeLog: [-8.5, -3.5],
    plotContext: null,
    coverageYear: null,
    coverageMonth: null,
    coverageSelectedDay: null,
    sortKey: "date",
    sortAsc: true,
    isRendering: false,
    calState: null, // { year, month0, selectedCompact, anchorEl, onSelect }
  };

  const els = {};

  function qs(id) {
    return document.getElementById(id);
  }

  function showStatus(msg, isError = false, html = false) {
    if (html) els.statusBanner.innerHTML = msg;
    else els.statusBanner.textContent = msg;
    els.statusBanner.classList.remove("hidden", "error");
    if (isError) els.statusBanner.classList.add("error");
  }

  function hideStatus() {
    els.statusBanner.classList.add("hidden");
  }

  function toIsoDate(compact) {
    return `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
  }

  function toDmyDate(compact) {
    return `${compact.slice(6, 8)}-${compact.slice(4, 6)}-${compact.slice(0, 4)}`;
  }

  function isoToDmy(isoYmd) {
    const [y, m, d] = isoYmd.split("-");
    return `${d}-${m}-${y}`;
  }

  function fmtUtc(epochSec, withSec = false) {
    if (epochSec == null || !Number.isFinite(epochSec)) return "—";
    const d = new Date(epochSec * 1000);
    const iso = d.toISOString();
    const dmy = isoToDmy(iso.slice(0, 10));
    return withSec ? `${dmy} ${iso.slice(11, 19)} UT` : `${dmy} ${iso.slice(11, 16)} UT`;
  }

  function fmtInputUtc(ms) {
    const iso = new Date(ms).toISOString();
    return `${isoToDmy(iso.slice(0, 10))} ${iso.slice(11, 16)}`;
  }

  function isoFromEpochSec(epochSec) {
    return new Date(epochSec * 1000).toISOString();
  }

  // Parse DD-MM-YYYY, DD/MM/YYYY, DDMMYYYY, or YYYY-MM-DD -> YYYYMMDD or null
  function parseFlexibleDateToCompact(raw) {
    const s = String(raw || "").trim();
    let m = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
    if (m) {
      const dd = Number(m[1]), mm = Number(m[2]), yyyy = Number(m[3]);
      if (isValidYmd(yyyy, mm, dd)) return `${m[3]}${m[2]}${m[1]}`;
      return null;
    }
    m = s.match(/^(\d{2})(\d{2})(\d{4})$/);
    if (m) {
      const dd = Number(m[1]), mm = Number(m[2]), yyyy = Number(m[3]);
      if (isValidYmd(yyyy, mm, dd)) return `${m[3]}${m[2]}${m[1]}`;
      return null;
    }
    m = s.match(/^(\d{4})[-/](\d{2})[-/](\d{2})$/);
    if (m) {
      const yyyy = Number(m[1]), mm = Number(m[2]), dd = Number(m[3]);
      if (isValidYmd(yyyy, mm, dd)) return `${m[1]}${m[2]}${m[3]}`;
      return null;
    }
    return null;
  }

  function isValidYmd(y, m, d) {
    if (m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }

  function parsePlotlyUtcMs(val) {
    if (typeof val === "number") return val;
    const s = String(val).trim();
    if (!s) return NaN;
    const iso = s.includes("T") ? s : s.replace(" ", "T");
    const withZone = /Z$|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : iso + "Z";
    return Date.parse(withZone);
  }

  // Parse "DD-MM-YYYY HH:MM[:SS]", "DD/MM/YYYY HH:MM", "DDMMYYYY HH:MM", "YYYY-MM-DD HH:MM", or "HH:MM"
  function parseUserUtcInput(raw, fallbackDateCompact) {
    const s = String(raw || "").trim();
    if (!s) return NaN;
    if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(s)) {
      const y = Number(fallbackDateCompact.slice(0, 4));
      const m = Number(fallbackDateCompact.slice(4, 6)) - 1;
      const d = Number(fallbackDateCompact.slice(6, 8));
      const parts = s.split(":");
      return Date.UTC(y, m, d, Number(parts[0]), Number(parts[1]), Number(parts[2] || 0));
    }
    const parts = s.split(/\s+/);
    if (parts.length === 2) {
      const dc = parseFlexibleDateToCompact(parts[0]);
      const tm = parts[1].match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
      if (dc && tm) {
        const y = Number(dc.slice(0, 4));
        const m = Number(dc.slice(4, 6)) - 1;
        const d = Number(dc.slice(6, 8));
        return Date.UTC(y, m, d, Number(tm[1]), Number(tm[2]), Number(tm[3] || 0));
      }
    }
    return parsePlotlyUtcMs(s);
  }

  function fluxToGoesClass(flux) {
    if (flux == null || !Number.isFinite(flux) || flux <= 0) return "";
    const bands = [
      [1e-4, "X"],
      [1e-5, "M"],
      [1e-6, "C"],
      [1e-7, "B"],
      [1e-8, "A"],
    ];
    for (const [thresh, letter] of bands) {
      if (flux >= thresh) {
        return `${letter}${(flux / thresh).toFixed(1)}`;
      }
    }
    return "<A1.0";
  }

  function parseHashParams() {
    const raw = window.location.hash.replace(/^#/, "");
    const params = new URLSearchParams(raw);
    return {
      tab: params.get("tab"),
      date: params.get("date"),
      span: params.get("span"),
      det: params.get("det"),
      rebin: params.get("rebin"),
      scale: params.get("scale"),
      gti: params.get("gti"),
      goes: params.get("goes"),
      fmarks: params.get("fmarks"),
      start: params.get("start"),
      end: params.get("end"),
    };
  }

  function updateHash() {
    const params = new URLSearchParams();
    const activeTab = document.querySelector(".nav-tab.active")?.dataset.tab || "plot";
    if (activeTab !== "plot") params.set("tab", activeTab);
    if (state.currentDate) params.set("date", state.currentDate);
    if (state.spanDays !== 1) params.set("span", String(state.spanDays));
    if (state.detector !== "SDD2") params.set("det", state.detector);
    if (state.cadence !== "1m") params.set("rebin", state.cadence);
    if (state.yScale !== "log") params.set("scale", state.yScale);
    if (!state.showGti) params.set("gti", "0");
    if (!state.showGoes) params.set("goes", "0");
    if (!state.showFlareMarkers) params.set("fmarks", "0");
    if (state.zoomRange) {
      params.set("start", new Date(state.zoomRange[0]).toISOString().slice(0, 19));
      params.set("end", new Date(state.zoomRange[1]).toISOString().slice(0, 19));
    }
    history.replaceState(null, "", "#" + params.toString());
  }

  async function fetchJson(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res.json();
  }

  async function load1mDay(dateCompact) {
    if (state.cache1m.has(dateCompact)) return state.cache1m.get(dateCompact);
    const data = await fetchJson(`data/1m/${dateCompact}.json`);
    state.cache1m.set(dateCompact, data);
    return data;
  }

  async function load1sDay(dateCompact) {
    if (state.cache1s.has(dateCompact)) return state.cache1s.get(dateCompact);
    const data = await fetchJson(`data/1s/${dateCompact}.json`);
    state.cache1s.set(dateCompact, data);
    return data;
  }

  async function loadGoesDay(dateCompact) {
    if (state.cacheGoes.has(dateCompact)) return state.cacheGoes.get(dateCompact);
    const meta = state.daysByCompact.get(dateCompact);
    if (!meta || !meta.has_goes) {
      state.cacheGoes.set(dateCompact, null);
      return null;
    }
    try {
      const data = await fetchJson(`data/goes/${dateCompact}.json`);
      state.cacheGoes.set(dateCompact, data);
      return data;
    } catch {
      state.cacheGoes.set(dateCompact, null);
      return null;
    }
  }

  // ---- Custom DD-MM-YYYY Calendar Popover ----
  function openCalendarPopover(anchorEl, initialCompact, onSelect) {
    const dc = initialCompact && /^\d{8}$/.test(initialCompact) ? initialCompact : state.currentDate;
    const year = Number(dc.slice(0, 4));
    const month0 = Number(dc.slice(4, 6)) - 1;
    state.calState = { year, month0, selectedCompact: dc, anchorEl, onSelect };
    renderCalendarPopover();
    els.calPopover.classList.remove("hidden");

    const rect = anchorEl.getBoundingClientRect();
    const popW = 248;
    const left = Math.min(window.innerWidth - popW - 10, Math.max(8, rect.left));
    const top = Math.min(window.innerHeight - 280, rect.bottom + 4);
    els.calPopover.style.left = `${left}px`;
    els.calPopover.style.top = `${top}px`;
  }

  function closeCalendarPopover() {
    els.calPopover.classList.add("hidden");
    state.calState = null;
  }

  function renderCalendarPopover() {
    const cs = state.calState;
    if (!cs) return;
    const years = [...new Set(state.coverage.days.map((d) => Number(d.date.slice(0, 4))))].sort((a, b) => b - a);
    if (!years.includes(cs.year)) years.push(cs.year);
    years.sort((a, b) => b - a);

    const firstDow = new Date(Date.UTC(cs.year, cs.month0, 1)).getUTCDay();
    const daysInMonth = new Date(Date.UTC(cs.year, cs.month0 + 1, 0)).getUTCDate();

    let html = `<div class="cal-pop-head">
      <button type="button" id="calPopPrev">&lt;</button>
      <div style="display:flex;gap:4px;">
        <select id="calPopMonth">${MONTH_NAMES.map((m, i) => `<option value="${i}" ${i === cs.month0 ? "selected" : ""}>${m.slice(0, 3)}</option>`).join("")}</select>
        <select id="calPopYear">${years.map((y) => `<option value="${y}" ${y === cs.year ? "selected" : ""}>${y}</option>`).join("")}</select>
      </div>
      <button type="button" id="calPopNext">&gt;</button>
    </div><div class="cal-pop-grid">`;

    for (const dw of ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"]) {
      html += `<div class="cal-pop-dow">${dw}</div>`;
    }
    for (let i = 0; i < firstDow; i++) html += `<div></div>`;
    for (let d = 1; d <= daysInMonth; d++) {
      const compact = `${cs.year}${String(cs.month0 + 1).padStart(2, "0")}${String(d).padStart(2, "0")}`;
      const hasData = state.daysByCompact.has(compact);
      const isSel = compact === cs.selectedCompact;
      const cls = `cal-pop-day${hasData ? " has-data" : ""}${isSel ? " selected" : ""}`;
      html += `<button type="button" class="${cls}" data-cal-dc="${compact}" title="${toDmyDate(compact)}${hasData ? " (SoLEXS available)" : ""}">${d}</button>`;
    }
    html += `</div>`;
    els.calPopover.innerHTML = html;

    qs("calPopPrev").addEventListener("click", (ev) => {
      ev.stopPropagation();
      cs.month0 -= 1;
      if (cs.month0 < 0) { cs.month0 = 11; cs.year -= 1; }
      renderCalendarPopover();
    });
    qs("calPopNext").addEventListener("click", (ev) => {
      ev.stopPropagation();
      cs.month0 += 1;
      if (cs.month0 > 11) { cs.month0 = 0; cs.year += 1; }
      renderCalendarPopover();
    });
    qs("calPopMonth").addEventListener("change", (ev) => {
      cs.month0 = Number(ev.target.value);
      renderCalendarPopover();
    });
    qs("calPopYear").addEventListener("change", (ev) => {
      cs.year = Number(ev.target.value);
      renderCalendarPopover();
    });
    els.calPopover.querySelectorAll("button[data-cal-dc]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const chosen = btn.dataset.calDc;
        const cb = cs.onSelect;
        closeCalendarPopover();
        cb(chosen);
      });
    });
  }

  function getSpanDates(startCompact, spanDays) {
    const y = Number(startCompact.slice(0, 4));
    const m = Number(startCompact.slice(4, 6)) - 1;
    const d = Number(startCompact.slice(6, 8));
    const base = Date.UTC(y, m, d);
    const out = [];
    for (let i = 0; i < spanDays; i++) {
      const dt = new Date(base + i * 86400000);
      const compact = dt.toISOString().slice(0, 10).replace(/-/g, "");
      if (state.daysByCompact.has(compact)) out.push(compact);
    }
    return out.length ? out : [startCompact];
  }

  function getDatesInWindow(startMs, endMs) {
    const out = [];
    for (const d of state.coverage.days) {
      const dayStartMs = Date.parse(d.date + "T00:00:00Z");
      const dayEndMs = dayStartMs + 86400000;
      if (dayEndMs > startMs && dayStartMs < endMs) {
        out.push(d.date_compact);
      }
    }
    return out;
  }

  function rebinSeconds(t0, counts, binSec) {
    const xs = [];
    const xMs = [];
    const ys = [];
    for (let i = 0; i < counts.length; i += binSec) {
      let sum = 0;
      let n = 0;
      const limit = Math.min(i + binSec, counts.length);
      for (let j = i; j < limit; j++) {
        const v = counts[j];
        if (v !== null && v !== undefined) {
          sum += v;
          n++;
        }
      }
      const midSec = t0 + i + binSec / 2;
      xs.push(isoFromEpochSec(midSec));
      xMs.push(midSec * 1000);
      ys.push(n > 0 ? Number((sum / n).toFixed(2)) : null);
    }
    return { xs, xMs, ys };
  }

  function extract1sAll(t0, counts) {
    const xs = new Array(counts.length);
    const xMs = new Array(counts.length);
    for (let i = 0; i < counts.length; i++) {
      const sec = t0 + i;
      xs[i] = isoFromEpochSec(sec);
      xMs[i] = sec * 1000;
    }
    return { xs, xMs, ys: counts };
  }

  function buildGapMarkersAndShapes(allGaps) {
    const gapPtsX = [];
    const gapText = [];
    const lineX = [];
    const lineY = [];
    const shapes = [];

    const drawAllAsShapes = allGaps.length <= 80;
    for (const [s, e] of allGaps) {
      const dur = Math.max(1, Math.round(e - s));
      const mid = (s + e) / 2;
      gapPtsX.push(isoFromEpochSec(mid));
      gapText.push(`Out of GTI: ${fmtUtc(s, true)} → ${fmtUtc(e, true)} (${dur}s)`);

      if (drawAllAsShapes || dur >= 30) {
        const pad = dur < 30 ? 15 : 0;
        shapes.push({
          type: "rect",
          xref: "x",
          yref: "y domain",
          x0: isoFromEpochSec(s - pad),
          x1: isoFromEpochSec(e + pad),
          y0: 0,
          y1: 1,
          fillcolor: "rgba(220, 53, 69, 0.16)",
          line: { color: "rgba(220, 53, 69, 0.42)", width: 1 },
          layer: "below",
        });
      } else {
        const isoMid = isoFromEpochSec(mid);
        lineX.push(isoMid, isoMid, null);
        lineY.push(0, 1, null);
      }
    }

    return { gapPtsX, gapText, lineX, lineY, shapes };
  }

  function computeGoesYRangeLog(gxMs, gb, ga, startMs, endMs) {
    let minF = Infinity;
    let maxF = -Infinity;
    for (let i = 0; i < gxMs.length; i++) {
      const t = gxMs[i];
      if (t < startMs || t > endMs) continue;
      const b = gb[i];
      const a = ga[i];
      if (b != null && b > 0) {
        if (b < minF) minF = b;
        if (b > maxF) maxF = b;
      }
      if (a != null && a > 0) {
        if (a < minF) minF = a;
        if (a > maxF) maxF = a;
      }
    }
    if (!Number.isFinite(minF) || !Number.isFinite(maxF)) return [-8.5, -3.5];

    let lo = Math.log10(minF * 0.55);
    let hi = Math.log10(maxF) + 0.62;
    if (hi - lo < 1.8) {
      const mid = (lo + hi) / 2;
      lo = mid - 0.9;
      hi = mid + 0.9;
    }
    return [lo, hi];
  }

  function buildGoesBandShapesAndLabels(y2MinLog, y2MaxLog, spanDates = [], viewStartMs = null, viewEndMs = null) {
    const defs = [
      { log0: -8, log1: -7, fill: "rgba(148, 163, 184, 0.08)", label: "A", color: "#64748b" },
      { log0: -7, log1: -6, fill: "rgba(34, 197, 94, 0.07)", label: "B", color: "#15803d" },
      { log0: -6, log1: -5, fill: "rgba(234, 179, 8, 0.09)", label: "C", color: "#a16207" },
      { log0: -5, log1: -4, fill: "rgba(249, 115, 22, 0.10)", label: "M", color: "#c2410c" },
      { log0: -4, log1: -1, fill: "rgba(239, 68, 68, 0.10)", label: "X", color: "#b91c1c" },
    ];
    const shapes = [];
    const annotations = [];

    for (const d of defs) {
      const vis0 = Math.max(y2MinLog, d.log0);
      const vis1 = Math.min(y2MaxLog, d.log1);
      if (vis1 <= vis0) continue;

      shapes.push({
        type: "rect",
        xref: "x domain",
        yref: "y2",
        x0: 0,
        x1: 1,
        y0: 10 ** vis0,
        y1: 10 ** vis1,
        fillcolor: d.fill,
        line: { width: 0 },
        layer: "below",
      });
      if (d.log0 > y2MinLog && d.log0 < y2MaxLog) {
        shapes.push({
          type: "line",
          xref: "x domain",
          yref: "y2",
          x0: 0,
          x1: 1,
          y0: 10 ** d.log0,
          y1: 10 ** d.log0,
          line: { color: "rgba(100, 116, 139, 0.35)", width: 1, dash: "dot" },
          layer: "below",
        });
      }
      if (vis1 - vis0 >= 0.25) {
        annotations.push({
          xref: "x domain",
          yref: "y2",
          x: 1.009,
          xanchor: "left",
          y: (vis0 + vis1) / 2,
          text: `<b>${d.label}</b>`,
          showarrow: false,
          font: { size: 11, color: d.color },
        });
      }
    }

    if (state.showFlareMarkers && spanDates.length) {
      for (const dc of spanDates) {
        const list = state.flaresByDate.get(dc) || [];
        for (const f of list) {
          const ms = f.peak_t * 1000;
          if (viewStartMs != null && viewEndMs != null && (ms < viewStartMs || ms > viewEndMs)) {
            continue;
          }
          const xIso = isoFromEpochSec(f.peak_t);
          shapes.push({
            type: "line",
            xref: "x",
            yref: "y2 domain",
            x0: xIso,
            x1: xIso,
            y0: 0,
            y1: 1,
            line: { color: "rgba(185, 28, 28, 0.45)", width: 1, dash: "dot" },
            layer: "below",
          });
          const labelY = Math.min(y2MaxLog - 0.16, Math.max(y2MinLog + 0.18, Math.log10(f.goes_flux) + 0.15));
          annotations.push({
            xref: "x",
            yref: "y2",
            x: xIso,
            y: labelY,
            text: `<b>${f.goes_class}</b>`,
            showarrow: false,
            xanchor: "center",
            yanchor: "bottom",
            font: { size: 10, color: "#991b1b" },
            bgcolor: "rgba(255, 255, 255, 0.80)",
            borderpad: 1,
          });
        }
      }
    }

    return { shapes, annotations };
  }

  function computeWindowStats(ctx, winStartMs, winEndMs) {
    const winStartSec = winStartMs / 1000;
    const winEndSec = winEndMs / 1000;
    const totalWinSec = Math.max(1, winEndSec - winStartSec);

    let inGtiSec = 0;
    for (const [gs, ge] of ctx.gtiIntervals) {
      const ov = Math.min(winEndSec, ge) - Math.max(winStartSec, gs);
      if (ov > 0) inGtiSec += ov;
    }
    const gtiPct = Math.min(100, (100 * inGtiSec) / totalWinSec);
    const outGtiSec = Math.max(0, Math.round(totalWinSec - inGtiSec));

    let peakVal = null;
    let peakMs = null;
    for (let i = 0; i < ctx.xMs.length; i++) {
      const t = ctx.xMs[i];
      if (t < winStartMs || t > winEndMs) continue;
      const v = ctx.ys[i];
      if (v != null && (peakVal === null || v > peakVal)) {
        peakVal = v;
        peakMs = t;
      }
    }

    return { gtiPct, outGtiSec, peakVal, peakMs };
  }

  function renderInlineFlaresBox(spanDates, viewStartMs, viewEndMs) {
    const dayFlares = [];
    for (const dc of spanDates) {
      const list = state.flaresByDate.get(dc);
      if (list) dayFlares.push(...list);
    }
    dayFlares.sort((a, b) => a.peak_t - b.peak_t);

    const inWinCount = dayFlares.filter(
      (f) => f.peak_t * 1000 >= viewStartMs && f.peak_t * 1000 <= viewEndMs
    ).length;

    const spanLabel =
      spanDates.length === 1
        ? toDmyDate(spanDates[0])
        : `${toDmyDate(spanDates[0])} – ${toDmyDate(spanDates[spanDates.length - 1])}`;
    els.inlineFlaresTitle.textContent = state.zoomRange
      ? `GOES Flares on ${spanLabel}: ${inWinCount} in window (${dayFlares.length} total)`
      : `GOES Flares Detected on ${spanLabel}: ${dayFlares.length}`;

    if (!dayFlares.length) {
      els.inlineFlaresBody.innerHTML =
        '<div style="padding:10px 12px;font-size:12.5px;color:#6c757d;">No GOES C1.0+ flare peaks detected on this date.</div>';
      return;
    }

    let html = `<table><thead><tr>
      <th>Date (DD-MM-YYYY)</th><th>Start (UT)</th><th>Peak (UT)</th><th>End (UT)</th><th>Class</th><th>GOES 1–8 Å (W/m²)</th><th>Observed by SoLEXS?</th><th>Action</th>
    </tr></thead><tbody>`;
    for (const f of dayFlares) {
      const clsLetter = f.goes_class[0];
      const clsColor =
        clsLetter === "X" ? "#b91c1c" : clsLetter === "M" ? "#c2410c" : "#a16207";
      const obs = f.solexs_observed || "No";
      const obsColor = obs === "Yes" ? "#146c43" : obs.startsWith("Partial") ? "#997404" : "#b02a37";
      const inView = f.peak_t * 1000 >= viewStartMs && f.peak_t * 1000 <= viewEndMs;
      const rowBg = state.zoomRange && inView ? "background:#fffbeb;" : "";
      html += `<tr style="${rowBg}">
        <td>${toDmyDate(f.date_compact)}</td>
        <td>${f.start_ut || "—"}</td>
        <td><strong>${f.peak_ut}</strong></td>
        <td>${f.end_ut || "—"}</td>
        <td style="color:${clsColor};font-weight:700;">${f.goes_class}</td>
        <td>${f.goes_flux.toExponential(2)}</td>
        <td style="color:${obsColor};font-weight:600;">${obs}</td>
        <td><button data-zoom-flare-dc="${f.date_compact}" data-zoom-flare-s="${f.start_t || f.peak_t}" data-zoom-flare-e="${f.end_t || f.peak_t}" style="height:22px;padding:1px 8px;font-size:12px;">Zoom</button></td>
      </tr>`;
    }
    html += "</tbody></table>";
    els.inlineFlaresBody.innerHTML = html;

    els.inlineFlaresBody.querySelectorAll("button[data-zoom-flare-dc]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const dc = btn.dataset.zoomFlareDc;
        const st = Number(btn.dataset.zoomFlareS);
        const et = Number(btn.dataset.zoomFlareE);
        const dayStartSec = Date.parse(toIsoDate(dc) + "T00:00:00Z") / 1000;
        const w0 = Math.max(dayStartSec, st - 900) * 1000;
        const w1 = Math.min(dayStartSec + 86400, et + 900) * 1000;
        state.zoomRange = [w0, w1];
        const update = {
          "xaxis.range": [new Date(w0).toISOString(), new Date(w1).toISOString()],
        };
        if (state.showGoes && state.plotContext?.gxMs?.length) {
          const newY2 = computeGoesYRangeLog(
            state.plotContext.gxMs,
            state.plotContext.gb,
            state.plotContext.ga,
            w0,
            w1
          );
          const bands = buildGoesBandShapesAndLabels(
            newY2[0],
            newY2[1],
            state.plotContext.spanDates,
            w0,
            w1
          );
          update["yaxis2.range"] = newY2;
          update["shapes"] = [...state.plotContext.baseShapes, ...bands.shapes];
          update["annotations"] = [...state.plotContext.baseAnnotations, ...bands.annotations];
        }
        Plotly.relayout(els.plotContainer, update);
        updateMetaAndInputs();
        updateHash();
      });
    });
  }

  function updateMetaAndInputs() {
    const ctx = state.plotContext;
    if (!ctx) return;

    const viewRange = state.zoomRange || state.fullRange;
    const [wStartMs, wEndMs] = viewRange;
    els.startUtInput.value = fmtInputUtc(wStartMs);
    els.endUtInput.value = fmtInputUtc(wEndMs);
    els.datePicker.value = toDmyDate(state.currentDate);

    const p = ctx.primaryPayload;
    const detInfo = p.detectors[state.detector] || {};
    const stats = computeWindowStats(ctx, wStartMs, wEndMs);
    const isZoomed = Boolean(state.zoomRange);
    const scopeLabel = isZoomed ? "Window" : "Day";

    const gtiClass = stats.outGtiSec > 0 ? "gti-warn" : "gti-ok";
    const gtiText = detInfo.available
      ? `<span class="${gtiClass}">${scopeLabel} GTI: ${stats.gtiPct.toFixed(2)}% (${stats.outGtiSec} s out-of-GTI)</span>`
      : `<span>${state.detector}: inactive (${detInfo.exposure_s ?? 0} s)</span>`;

    const peakText =
      stats.peakVal != null
        ? `${scopeLabel} Peak (${state.cadence}): ${stats.peakVal.toLocaleString()} cps @ ${fmtUtc(stats.peakMs / 1000, state.cadence !== "1m").slice(11)}`
        : "";

    const goesCls = fluxToGoesClass(ctx.goesPeakFlux);
    const goesText = ctx.goesSources.length
      ? ` | GOES Peak: <strong>${goesCls}</strong> (${ctx.goesSources[0].split(" (")[0]})`
      : "";

    els.metaSummary.innerHTML = `<strong>${toDmyDate(p.date_compact)}</strong> | ${state.detector} | ${gtiText}${peakText ? " | " + peakText : ""}${goesText}`;
    els.metaLinks.innerHTML = `FITS files &amp; calibration: <a href="https://pradan.issdc.gov.in/al1" target="_blank" rel="noopener">ISSDC PRADAN</a> (user registration required)`;

    renderInlineFlaresBox(ctx.spanDates, wStartMs, wEndMs);
  }

  function computeSolexsYRange(ys, yScale, xMs = null, startMs = null, endMs = null) {
    let yMin = Infinity;
    let yMax = -Infinity;
    for (let i = 0; i < ys.length; i++) {
      if (xMs && startMs != null && endMs != null) {
        const t = xMs[i];
        if (t < startMs || t > endMs) continue;
      }
      const v = ys[i];
      if (v == null || !Number.isFinite(v)) continue;
      if (yScale === "log" && v <= 0) continue;
      if (v < yMin) yMin = v;
      if (v > yMax) yMax = v;
    }
    if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) return null;
    if (yScale === "log") {
      return [Math.log10(yMin * 0.65), Math.log10(yMax * 1.45)];
    }
    const span = Math.max(1, yMax - yMin);
    return [Math.max(0, yMin - 0.05 * span), yMax + 0.1 * span];
  }

  async function renderPlot() {
    if (!window.Plotly) {
      showStatus("Plotly.js could not be loaded (check internet connection to cdn.plot.ly).", true);
      return;
    }
    if (!state.currentDate || state.isRendering) return;
    state.isRendering = true;

    try {
      let spanDates;
      if (state.zoomRange) {
        const winDates = getDatesInWindow(state.zoomRange[0], state.zoomRange[1]);
        spanDates = winDates.length ? winDates : getSpanDates(state.currentDate, state.spanDays);
      } else {
        spanDates = getSpanDates(state.currentDate, state.spanDays);
      }

      if (spanDates.length > 2 && state.cadence === "1s") {
        state.cadence = "1m";
        els.cadenceSelect.value = "1m";
      }

      const dayPayloads = await Promise.all(spanDates.map(load1mDay));

      if (!dayPayloads[0].detectors[state.detector]?.available) {
        const fallback = dayPayloads[0].active_detectors[0];
        if (fallback) {
          state.detector = fallback;
          els.detSelect.value = fallback;
        }
      }

      for (const opt of els.detSelect.options) {
        const dInfo = dayPayloads[0].detectors[opt.value];
        opt.disabled = !dInfo?.available;
        opt.textContent = dInfo?.available
          ? `${opt.value} (${Math.round(dInfo.exposure_s)}s)`
          : `${opt.value} (inactive)`;
      }

      const fullStartMs = state.zoomRange
        ? Math.min(dayPayloads[0].day_start * 1000, state.zoomRange[0])
        : dayPayloads[0].day_start * 1000;
      const fullEndMs = state.zoomRange
        ? Math.max((dayPayloads[dayPayloads.length - 1].day_start + 86400) * 1000, state.zoomRange[1])
        : (dayPayloads[dayPayloads.length - 1].day_start + 86400) * 1000;
      state.fullRange = [
        dayPayloads[0].day_start * 1000,
        (dayPayloads[dayPayloads.length - 1].day_start + 86400) * 1000,
      ];
      const viewStartMs = state.zoomRange ? state.zoomRange[0] : fullStartMs;
      const viewEndMs = state.zoomRange ? state.zoomRange[1] : fullEndMs;

      const bin = state.cadence;
      let sx = [];
      let sxMs = [];
      let sy = [];

      if (bin === "1m") {
        for (const dp of dayPayloads) {
          const dInfo = dp.detectors[state.detector];
          if (!dInfo?.available) continue;
          const { t, mean } = dInfo.series;
          for (let i = 0; i < t.length; i++) {
            sx.push(isoFromEpochSec(t[i]));
            sxMs.push(t[i] * 1000);
            sy.push(mean[i]);
          }
        }
      } else {
        const raw1sList = await Promise.all(dayPayloads.map((dp) => load1sDay(dp.date_compact)));
        for (const p1s of raw1sList) {
          const d1s = p1s.detectors[state.detector];
          if (!d1s) continue;
          const slice =
            bin === "1s"
              ? extract1sAll(d1s.t0, d1s.counts)
              : rebinSeconds(d1s.t0, d1s.counts, bin === "30s" ? 30 : 10);
          sx.push(...slice.xs);
          sxMs.push(...slice.xMs);
          sy.push(...slice.ys);
        }
      }

      const traces = [
        {
          x: sx,
          y: sy,
          type: "scatter",
          mode: "lines",
          name: `SoLEXS ${state.detector} (${bin})`,
          line: { color: "#111111", width: bin === "1s" ? 1.0 : 1.4 },
          connectgaps: false,
          hovertemplate: "%{x|%d-%m-%Y %H:%M:%S} UT<br>SoLEXS: <b>%{y:.2f} counts/s</b><extra></extra>",
        },
      ];

      const allGaps = [];
      const allGtis = [];
      for (const dp of dayPayloads) {
        const dInfo = dp.detectors[state.detector];
        if (dInfo?.available) {
          if (dInfo.gaps) allGaps.push(...dInfo.gaps);
          if (dInfo.gti) allGtis.push(...dInfo.gti);
        }
      }

      let shapes = [];
      let hasGapAxis = false;
      if (state.showGti && allGaps.length) {
        const gRes = buildGapMarkersAndShapes(allGaps);
        shapes = gRes.shapes;
        hasGapAxis = true;
        if (gRes.lineX.length) {
          traces.push({
            x: gRes.lineX,
            y: gRes.lineY,
            xaxis: "x",
            yaxis: "y3",
            type: "scatter",
            mode: "lines",
            name: `Out-of-GTI (${allGaps.length})`,
            line: { color: "rgba(220, 53, 69, 0.55)", width: 1.5 },
            connectgaps: false,
            hoverinfo: "skip",
          });
        }
        if (gRes.gapPtsX.length) {
          traces.push({
            x: gRes.gapPtsX,
            y: gRes.gapPtsX.map(() => 0.03),
            xaxis: "x",
            yaxis: "y3",
            type: "scatter",
            mode: "markers",
            name: gRes.lineX.length ? "Gap timestamps" : `Out-of-GTI (${allGaps.length})`,
            showlegend: !gRes.lineX.length,
            marker: { symbol: "triangle-up", size: 6, color: "#dc3545" },
            text: gRes.gapText,
            hovertemplate: "%{text}<extra></extra>",
          });
        }
      }

      const baseShapes = shapes.slice();
      const annotations = [];
      const baseAnnotations = [];
      const goesSources = [];
      let goesPeakFlux = null;
      let gx = [];
      let gxMs = [];
      let gb = [];
      let ga = [];
      const hasGoesSub = state.showGoes;

      if (hasGoesSub) {
        const goesList = await Promise.all(spanDates.map(loadGoesDay));
        const gbText = [];
        for (const g of goesList) {
          if (!g) continue;
          if (g.source && !goesSources.includes(g.source)) goesSources.push(g.source);
          for (let i = 0; i < g.t.length; i++) {
            const b = g.xrs_b[i];
            const a = g.xrs_a[i];
            gx.push(isoFromEpochSec(g.t[i]));
            gxMs.push(g.t[i] * 1000);
            gb.push(b);
            gbText.push(b != null ? `${b.toExponential(2)} W/m² (${fluxToGoesClass(b)})` : "—");
            ga.push(a);
            if (b != null && (goesPeakFlux === null || b > goesPeakFlux)) {
              goesPeakFlux = b;
            }
          }
        }

        const fullY2Range = computeGoesYRangeLog(gxMs, gb, ga, fullStartMs, fullEndMs);
        const viewY2Range = computeGoesYRangeLog(gxMs, gb, ga, viewStartMs, viewEndMs);
        state.goesFullRangeLog = fullY2Range;

        if (gx.length) {
          const bands = buildGoesBandShapesAndLabels(
            viewY2Range[0],
            viewY2Range[1],
            spanDates,
            viewStartMs,
            viewEndMs
          );
          shapes.push(...bands.shapes);
          annotations.push(...bands.annotations);

          traces.push({
            x: gx,
            y: gb,
            xaxis: "x",
            yaxis: "y2",
            type: "scatter",
            mode: "lines",
            name: "GOES 1.0–8.0 Å (Long)",
            line: { color: "#dc2626", width: 1.6 },
            text: gbText,
            hovertemplate: "GOES 1–8Å: <b>%{text}</b><extra></extra>",
          });
          traces.push({
            x: gx,
            y: ga,
            xaxis: "x",
            yaxis: "y2",
            type: "scatter",
            mode: "lines",
            name: "GOES 0.5–4.0 Å (Short)",
            line: { color: "#2563eb", width: 1.2 },
            hovertemplate: "GOES 0.5–4Å: %{y:.2e} W/m²<extra></extra>",
          });
        } else {
          traces.push({
            x: [isoFromEpochSec(viewStartMs / 1000)],
            y: [1e-6],
            xaxis: "x",
            yaxis: "y2",
            type: "scatter",
            mode: "markers",
            marker: { opacity: 0 },
            showlegend: false,
            hoverinfo: "skip",
          });
          annotations.push({
            xref: "paper",
            yref: "y2 domain",
            x: 0.5,
            y: 0.5,
            text: "No GOES XRS file cached for this date (run build_data.py --fetch-goes --goes-only)",
            showarrow: false,
            font: { size: 12, color: "#6c757d" },
          });
        }
      }

      const fullSolexsYRange = computeSolexsYRange(sy, state.yScale);
      const solexsYRange = computeSolexsYRange(sy, state.yScale, sxMs, viewStartMs, viewEndMs) || fullSolexsYRange;
      const activeY2Range = hasGoesSub ? computeGoesYRangeLog(gxMs, gb, ga, viewStartMs, viewEndMs) : null;

      const layout = {
        paper_bgcolor: "#ffffff",
        plot_bgcolor: "#ffffff",
        font: { color: "#212529", size: 12, family: "-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" },
        margin: { l: 74, r: 38, t: 36, b: 48 },
        hovermode: "x unified",
        dragmode: "zoom",
        legend: {
          orientation: "h",
          y: 1.06,
          x: 0,
          bgcolor: "rgba(255,255,255,0.9)",
          font: { size: 11 },
        },
        xaxis: {
          type: "date",
          range: [isoFromEpochSec(viewStartMs / 1000), isoFromEpochSec(viewEndMs / 1000)],
          gridcolor: "#e9ecef",
          linecolor: "#6c757d",
          linewidth: 1,
          mirror: "allticks",
          ticks: "inside",
          ticklen: 5,
          zeroline: false,
          title: "Time (UTC)",
        },
        yaxis: {
          title: "SoLEXS Counts / s (2–22 keV)",
          type: state.yScale,
          domain: hasGoesSub ? [0.46, 1.0] : [0.0, 1.0],
          range: solexsYRange || undefined,
          autorange: solexsYRange ? false : true,
          dtick: state.yScale === "log" ? 1 : undefined,
          exponentformat: "power",
          gridcolor: "#e9ecef",
          linecolor: "#6c757d",
          linewidth: 1,
          mirror: "allticks",
          ticks: "inside",
          ticklen: 5,
          minor: {
            showgrid: true,
            gridcolor: "#f4f6f8",
            ticks: "inside",
            ticklen: 3,
          },
          zeroline: false,
        },
        shapes,
        annotations,
      };

      if (hasGoesSub) {
        layout.yaxis2 = {
          title: "GOES Flux (W/m²)",
          type: "log",
          range: activeY2Range,
          autorange: false,
          dtick: 1,
          exponentformat: "power",
          domain: [0.0, 0.39],
          gridcolor: "#e9ecef",
          linecolor: "#6c757d",
          linewidth: 1,
          mirror: "allticks",
          ticks: "inside",
          ticklen: 5,
          zeroline: false,
        };
      }

      if (hasGapAxis) {
        layout.yaxis3 = {
          overlaying: "y",
          range: [0, 1],
          visible: false,
          fixedrange: true,
        };
      }

      const config = {
        responsive: true,
        displaylogo: false,
        doubleClick: "reset",
        modeBarButtonsToRemove: ["lasso2d", "select2d"],
      };

      state.plotContext = {
        spanDates,
        primaryPayload: dayPayloads[0],
        gtiIntervals: allGtis,
        xMs: sxMs,
        ys: sy,
        solexsYRange: fullSolexsYRange,
        baseShapes,
        baseAnnotations,
        gxMs,
        gb,
        ga,
        goesSources,
        goesPeakFlux,
      };

      await Plotly.react(els.plotContainer, traces, layout, config);
      attachPlotEvents();
      updateMetaAndInputs();
      updateHash();
      hideStatus();
    } catch (err) {
      showStatus(`Failed to render plot: ${err.message}`, true);
    } finally {
      state.isRendering = false;
    }
  }

  let eventsBound = false;
  function attachPlotEvents() {
    if (eventsBound) return;
    eventsBound = true;

    els.plotContainer.on("plotly_relayout", (ev) => {
      if (state.isRendering) return;
      if (ev["xaxis.autorange"]) {
        state.zoomRange = null;
        if (state.fullRange) {
          const resetUpdate = {
            "xaxis.range": [
              isoFromEpochSec(state.fullRange[0] / 1000),
              isoFromEpochSec(state.fullRange[1] / 1000),
            ],
          };
          if (state.plotContext?.solexsYRange) {
            resetUpdate["yaxis.range"] = state.plotContext.solexsYRange;
          } else {
            resetUpdate["yaxis.autorange"] = true;
          }
          if (state.showGoes && state.goesFullRangeLog) {
            const bands = buildGoesBandShapesAndLabels(
              state.goesFullRangeLog[0],
              state.goesFullRangeLog[1],
              state.plotContext?.spanDates || [],
              state.fullRange[0],
              state.fullRange[1]
            );
            resetUpdate["yaxis2.range"] = state.goesFullRangeLog;
            resetUpdate["shapes"] = [...(state.plotContext?.baseShapes || []), ...bands.shapes];
            resetUpdate["annotations"] = [...(state.plotContext?.baseAnnotations || []), ...bands.annotations];
          }
          Plotly.relayout(els.plotContainer, resetUpdate);
        }
        updateMetaAndInputs();
        updateHash();
        return;
      }

      const x0 = ev["xaxis.range[0]"] ?? (Array.isArray(ev["xaxis.range"]) ? ev["xaxis.range"][0] : null);
      const x1 = ev["xaxis.range[1]"] ?? (Array.isArray(ev["xaxis.range"]) ? ev["xaxis.range"][1] : null);
      if (x0 != null && x1 != null) {
        const ms0 = parsePlotlyUtcMs(x0);
        const ms1 = parsePlotlyUtcMs(x1);
        if (Number.isFinite(ms0) && Number.isFinite(ms1) && ms1 > ms0) {
          if (
            state.fullRange &&
            ms0 <= state.fullRange[0] + 1000 &&
            ms1 >= state.fullRange[1] - 1000
          ) {
            state.zoomRange = null;
          } else {
            state.zoomRange = [ms0, ms1];
          }
          const userZoomedY1 = ev["yaxis.range[0]"] != null || Array.isArray(ev["yaxis.range"]);
          const userZoomedY2 = ev["yaxis2.range[0]"] != null || Array.isArray(ev["yaxis2.range"]);
          const relayoutFix = {};
          if (!userZoomedY1 && state.plotContext?.xMs?.length) {
            const newY1 = computeSolexsYRange(
              state.plotContext.ys,
              state.yScale,
              state.plotContext.xMs,
              ms0,
              ms1
            );
            if (newY1) relayoutFix["yaxis.range"] = newY1;
          }
          if (!userZoomedY2 && state.showGoes && state.plotContext?.gxMs?.length) {
            const newY2 = computeGoesYRangeLog(
              state.plotContext.gxMs,
              state.plotContext.gb,
              state.plotContext.ga,
              ms0,
              ms1
            );
            const bands = buildGoesBandShapesAndLabels(
              newY2[0],
              newY2[1],
              state.plotContext.spanDates,
              ms0,
              ms1
            );
            relayoutFix["yaxis2.range"] = newY2;
            relayoutFix["shapes"] = [...state.plotContext.baseShapes, ...bands.shapes];
            relayoutFix["annotations"] = [...state.plotContext.baseAnnotations, ...bands.annotations];
          }
          if (Object.keys(relayoutFix).length) {
            state.isRendering = true;
            Plotly.relayout(els.plotContainer, relayoutFix).finally(() => {
              state.isRendering = false;
            });
          }
          updateMetaAndInputs();
          updateHash();
        }
      }
    });
  }

  function applyCustomTimeRange() {
    const ms0 = parseUserUtcInput(els.startUtInput.value, state.currentDate);
    const ms1 = parseUserUtcInput(els.endUtInput.value, state.currentDate);
    if (!Number.isFinite(ms0) || !Number.isFinite(ms1) || ms1 <= ms0) {
      showStatus("Enter valid UTC times (e.g. 25-02-2025 10:30 and 25-02-2025 17:00, or 10:30 and 17:00).", true);
      return;
    }

    const winDates = getDatesInWindow(ms0, ms1);
    if (!winDates.length) {
      const startCompact = new Date(ms0).toISOString().slice(0, 10).replace(/-/g, "");
      const nearest = findNearestDate(startCompact);
      showStatus(
        `No indexed SoLEXS data inside this window. <button id="jumpNearestBtn" style="margin-left:8px;height:22px;">Open nearest (${toDmyDate(nearest)})</button>`,
        true,
        true
      );
      qs("jumpNearestBtn")?.addEventListener("click", () => openDateInPlot(nearest));
      return;
    }
    if (winDates.length > 31) {
      showStatus("Please select a window of 31 days or fewer for quicklook plotting.", true);
      return;
    }
    hideStatus();

    const loadedSet = new Set(state.plotContext?.spanDates || []);
    const allLoaded = winDates.every((dc) => loadedSet.has(dc));
    const needReload =
      !allLoaded || !state.fullRange || ms0 < state.fullRange[0] || ms1 > state.fullRange[1];

    if (needReload) {
      state.currentDate = winDates[0];
      els.datePicker.value = toDmyDate(winDates[0]);
      state.zoomRange = [ms0, ms1];
      updateDayButtons();
      renderPlot();
      return;
    }

    state.zoomRange = [ms0, ms1];
    const update = {
      "xaxis.range": [new Date(ms0).toISOString(), new Date(ms1).toISOString()],
    };
    const newY1 = computeSolexsYRange(
      state.plotContext.ys,
      state.yScale,
      state.plotContext.xMs,
      ms0,
      ms1
    );
    if (newY1) update["yaxis.range"] = newY1;
    if (state.showGoes && state.plotContext?.gxMs?.length) {
      const newY2 = computeGoesYRangeLog(
        state.plotContext.gxMs,
        state.plotContext.gb,
        state.plotContext.ga,
        ms0,
        ms1
      );
      const bands = buildGoesBandShapesAndLabels(
        newY2[0],
        newY2[1],
        state.plotContext.spanDates,
        ms0,
        ms1
      );
      update["yaxis2.range"] = newY2;
      update["shapes"] = [...state.plotContext.baseShapes, ...bands.shapes];
      update["annotations"] = [...state.plotContext.baseAnnotations, ...bands.annotations];
    }
    state.isRendering = true;
    Plotly.relayout(els.plotContainer, update).finally(() => {
      state.isRendering = false;
    });
    updateMetaAndInputs();
    updateHash();
  }

  function findNearestDate(targetCompact) {
    const targetMs = Date.parse(toIsoDate(targetCompact) + "T00:00:00Z");
    let best = state.coverage.days[state.coverage.days.length - 1].date_compact;
    let bestDiff = Infinity;
    for (const d of state.coverage.days) {
      const ms = Date.parse(d.date + "T00:00:00Z");
      const diff = Math.abs(ms - targetMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = d.date_compact;
      }
    }
    return best;
  }

  // ---- GTI Coverage: Year -> Month -> Date drill-down (No counts!) ----
  function renderCoverageView() {
    const days = state.coverage.days;
    const yearsSet = new Set();
    for (const ym of state.crawledMonths) yearsSet.add(ym.slice(0, 4));
    for (const d of days) yearsSet.add(d.date.slice(0, 4));
    const years = [...yearsSet].sort().reverse();

    if (!state.coverageYear || !yearsSet.has(state.coverageYear)) {
      state.coverageYear = years[0];
    }

    // Build year bar buttons
    els.coverageYearBar.innerHTML = "";
    for (const yr of years) {
      const yrDays = days.filter((d) => d.date.startsWith(yr + "-"));
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `year-btn${yr === state.coverageYear ? " active" : ""}`;
      btn.textContent = `${yr} (${yrDays.length} days)`;
      btn.addEventListener("click", () => {
        state.coverageYear = yr;
        state.coverageMonth = null;
        state.coverageSelectedDay = null;
        renderCoverageView();
      });
      els.coverageYearBar.appendChild(btn);
    }

    const months = new Map();
    for (const ym of state.crawledMonths) {
      if (ym.startsWith(state.coverageYear + "-")) months.set(ym, new Map());
    }
    for (const d of days) {
      if (!d.date.startsWith(state.coverageYear + "-")) continue;
      const ym = d.date.slice(0, 7);
      if (!months.has(ym)) months.set(ym, new Map());
      months.get(ym).set(Number(d.date.slice(8, 10)), d);
    }

    const monthKeys = [...months.keys()].sort().reverse();
    if (!state.coverageMonth || !months.has(state.coverageMonth)) {
      state.coverageMonth = monthKeys[0] || null;
    }

    els.calendarGrid.innerHTML = "";
    for (const ym of monthKeys) {
      const dayMap = months.get(ym);
      const [yStr, mStr] = ym.split("-");
      const y = Number(yStr);
      const m = Number(mStr) - 1;
      const firstDow = new Date(Date.UTC(y, m, 1)).getUTCDay();
      const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      const monthName = `${MONTH_NAMES[m]} ${y}`;
      const isCrawledMonth = state.crawledMonths.has(ym);

      const card = document.createElement("div");
      card.className = `month-card${ym === state.coverageMonth ? " selected-month" : ""}`;
      let html = `<div class="month-title">${monthName} (${dayMap.size} days)</div><div class="dow-row">`;
      for (const dw of ["S", "M", "T", "W", "T", "F", "S"]) {
        html += `<div class="dow-cell">${dw}</div>`;
      }
      html += `</div><div class="days-grid">`;
      for (let i = 0; i < firstDow; i++) html += `<div class="day-cell empty"></div>`;
      for (let dNum = 1; dNum <= daysInMonth; dNum++) {
        const info = dayMap.get(dNum);
        if (!info) {
          if (isCrawledMonth) {
            const isoD = `${ym}-${String(dNum).padStart(2, "0")}`;
            html += `<div class="day-cell cov-missing" title="${isoToDmy(isoD)}: No file on ISSDC">${dNum}</div>`;
          } else {
            html += `<div class="day-cell">${dNum}</div>`;
          }
        } else {
          let covClass = "cov-low";
          if (info.gti_pct >= 99.9) covClass = "cov-full";
          else if (info.gti_pct >= 90.0) covClass = "cov-good";
          else if (info.gti_pct >= 50.0) covClass = "cov-partial";
          const selCls = info.date_compact === state.coverageSelectedDay ? " selected-day" : "";
          html += `<div class="day-cell has-data ${covClass}${selCls}" data-date="${info.date_compact}" title="${toDmyDate(info.date_compact)}: GTI ${info.gti_pct.toFixed(2)}% (double-click to plot)">${dNum}</div>`;
        }
      }
      html += `</div>`;
      card.innerHTML = html;

      // Click anywhere on month card (outside day cell) selects the month
      card.addEventListener("click", (ev) => {
        if (ev.target.closest(".day-cell.has-data")) return;
        state.coverageMonth = ym;
        state.coverageSelectedDay = null;
        renderCoverageView();
      });

      els.calendarGrid.appendChild(card);
    }

    els.calendarGrid.querySelectorAll(".day-cell.has-data").forEach((cell) => {
      cell.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const dc = cell.dataset.date;
        state.coverageMonth = `${dc.slice(0, 4)}-${dc.slice(4, 6)}`;
        state.coverageSelectedDay = dc;
        renderCoverageView();
      });
      cell.addEventListener("dblclick", (ev) => {
        ev.stopPropagation();
        openDateInPlot(cell.dataset.date);
      });
    });

    renderCatalogTable();
  }

  function renderCatalogTable() {
    const tbody = els.catalogTable.querySelector("tbody");
    tbody.innerHTML = "";
    if (!state.coverageMonth) {
      els.monthTableTitle.textContent = "No month selected";
      return;
    }

    const [yStr, mStr] = state.coverageMonth.split("-");
    const monthLabel = `${MONTH_NAMES[Number(mStr) - 1]} ${yStr}`;
    const rows = state.coverage.days
      .filter((d) => d.date.startsWith(state.coverageMonth + "-"))
      .slice()
      .sort((a, b) => {
        const va = a[state.sortKey];
        const vb = b[state.sortKey];
        if (va === vb) return 0;
        const cmp = va > vb ? 1 : -1;
        return state.sortAsc ? cmp : -cmp;
      });

    els.monthTableTitle.textContent = `${monthLabel} — ${rows.length} observed days`;

    for (const d of rows) {
      let gtiColor = "#b02a37";
      if (d.gti_pct >= 99.9) gtiColor = "#146c43";
      else if (d.gti_pct >= 90.0) gtiColor = "#055160";
      else if (d.gti_pct >= 50.0) gtiColor = "#997404";

      const sdd2Obs =
        d.sdd2_exposure_s > 0
          ? `<span style="color:#146c43;font-weight:600;">Yes</span> (${Math.round(d.sdd2_exposure_s).toLocaleString()} s)`
          : `<span style="color:#6c757d;">No</span>`;
      const sdd1Obs =
        d.sdd1_exposure_s > 0
          ? `<span style="color:#146c43;font-weight:600;">Yes</span> (${Math.round(d.sdd1_exposure_s).toLocaleString()} s)`
          : `<span style="color:#6c757d;">No</span>`;

      const isSel = d.date_compact === state.coverageSelectedDay;
      const tr = document.createElement("tr");
      if (isSel) tr.style.background = "#eaf4fc";
      tr.innerHTML = `
        <td><strong>${toDmyDate(d.date_compact)}</strong></td>
        <td style="color:${gtiColor};font-weight:600;">${d.gti_pct.toFixed(2)}%</td>
        <td>${sdd2Obs}</td>
        <td>${sdd1Obs}</td>
        <td>${d.gti_intervals}</td>
        <td>${d.out_gti_samples}</td>
        <td>
          <button data-open="${d.date_compact}" style="height:24px;padding:1px 8px;font-size:12px;">Plot</button>
        </td>
      `;
      tbody.appendChild(tr);
      if (isSel) tr.scrollIntoView({ block: "nearest" });
    }

    tbody.querySelectorAll("button[data-open]").forEach((btn) => {
      btn.addEventListener("click", () => openDateInPlot(btn.dataset.open));
    });
  }

  function switchTab(tabName) {
    document.querySelectorAll(".nav-tab").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tabName);
    });
    els.viewPlot.classList.toggle("hidden", tabName !== "plot");
    els.viewCoverage.classList.toggle("hidden", tabName !== "coverage");
    els.viewAbout.classList.toggle("hidden", tabName !== "about");
    closeCalendarPopover();
    if (tabName === "plot" && window.Plotly && els.plotContainer.data) {
      Plotly.Plots.resize(els.plotContainer);
    }
    updateHash();
  }

  function openDateInPlot(dateCompact, customZoomRange = null) {
    state.currentDate = dateCompact;
    state.spanDays = 1;
    state.zoomRange = customZoomRange;
    els.datePicker.value = toDmyDate(dateCompact);
    els.spanSelect.value = "1";
    updateDayButtons();
    switchTab("plot");
    renderPlot();
  }

  function handleTypedDatePicker() {
    const dc = parseFlexibleDateToCompact(els.datePicker.value);
    if (!dc) {
      showStatus("Enter date as DD-MM-YYYY (e.g. 25-02-2025) or use the calendar button.", true);
      return;
    }
    if (state.daysByCompact.has(dc)) {
      openDateInPlot(dc);
    } else {
      const nearest = findNearestDate(dc);
      showStatus(
        `No indexed SoLEXS data for ${toDmyDate(dc)}. <button id="jumpNearestBtn" style="margin-left:8px;height:22px;">Open nearest (${toDmyDate(nearest)})</button>`,
        true,
        true
      );
      qs("jumpNearestBtn")?.addEventListener("click", () => openDateInPlot(nearest));
    }
  }

  function updateDayButtons() {
    const idx = state.coverage.days.findIndex((d) => d.date_compact === state.currentDate);
    els.prevDayBtn.disabled = idx <= 0;
    els.nextDayBtn.disabled = idx < 0 || idx >= state.coverage.days.length - 1;
  }

  async function exportVisibleCsv() {
    if (!state.currentDate) return;
    const spanDates = getSpanDates(state.currentDate, state.spanDays);
    const bin = state.cadence;
    const lines = ["utc_iso,counts_per_s,detector,rebin"];

    if (bin === "1m") {
      const payloads = await Promise.all(spanDates.map(load1mDay));
      for (const dp of payloads) {
        const dInfo = dp.detectors[state.detector];
        if (!dInfo?.available) continue;
        const { t, mean } = dInfo.series;
        for (let i = 0; i < t.length; i++) {
          const ms = t[i] * 1000;
          if (state.zoomRange && (ms < state.zoomRange[0] || ms > state.zoomRange[1])) continue;
          if (mean[i] != null) {
            lines.push(`${isoFromEpochSec(t[i])},${mean[i]},${state.detector},1m`);
          }
        }
      }
    } else {
      const payloads = await Promise.all(spanDates.map(load1sDay));
      for (const p1s of payloads) {
        const d1s = p1s.detectors[state.detector];
        if (!d1s) continue;
        const slice =
          bin === "1s"
            ? extract1sAll(d1s.t0, d1s.counts)
            : rebinSeconds(d1s.t0, d1s.counts, bin === "30s" ? 30 : 10);
        for (let i = 0; i < slice.xs.length; i++) {
          const ms = slice.xMs[i];
          if (state.zoomRange && (ms < state.zoomRange[0] || ms > state.zoomRange[1])) continue;
          if (slice.ys[i] != null) {
            lines.push(`${slice.xs[i]},${slice.ys[i]},${state.detector},${bin}`);
          }
        }
      }
    }

    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `solexs_${state.currentDate}_${state.detector}_${bin}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  async function init() {
    els.statusBanner = qs("statusBanner");
    els.calPopover = qs("calPopover");
    els.viewPlot = qs("view-plot");
    els.viewCoverage = qs("view-coverage");
    els.viewAbout = qs("view-about");
    els.datePicker = qs("datePicker");
    els.dateCalBtn = qs("dateCalBtn");
    els.prevDayBtn = qs("prevDayBtn");
    els.nextDayBtn = qs("nextDayBtn");
    els.spanSelect = qs("spanSelect");
    els.startUtInput = qs("startUtInput");
    els.startCalBtn = qs("startCalBtn");
    els.endUtInput = qs("endUtInput");
    els.endCalBtn = qs("endCalBtn");
    els.applyRangeBtn = qs("applyRangeBtn");
    els.detSelect = qs("detSelect");
    els.cadenceSelect = qs("cadenceSelect");
    els.scaleSelect = qs("scaleSelect");
    els.toggleGti = qs("toggleGti");
    els.toggleGoes = qs("toggleGoes");
    els.toggleFlareMarkers = qs("toggleFlareMarkers");
    els.resetZoomBtn = qs("resetZoomBtn");
    els.shareUrlBtn = qs("shareUrlBtn");
    els.exportCsvBtn = qs("exportCsvBtn");
    els.exportPngBtn = qs("exportPngBtn");
    els.plotContainer = qs("plotContainer");
    els.metaSummary = qs("metaSummary");
    els.metaLinks = qs("metaLinks");
    els.inlineFlaresBox = qs("inlineFlaresBox");
    els.inlineFlaresTitle = qs("inlineFlaresTitle");
    els.inlineFlaresBody = qs("inlineFlaresBody");
    els.coverageYearBar = qs("coverageYearBar");
    els.calendarGrid = qs("calendarGrid");
    els.monthTableTitle = qs("monthTableTitle");
    els.catalogTable = qs("catalogTable");
    els.footerMeta = qs("footerMeta");

    try {
      state.coverage = await fetchJson("data/coverage.json");
    } catch (err) {
      showStatus(
        `Could not load data/coverage.json (${err.message}). Serve over HTTP via python3 Portal/serve.py.`,
        true
      );
      return;
    }

    try {
      state.flaresData = await fetchJson("data/flares.json");
      for (const f of state.flaresData.flares || []) {
        if (!state.flaresByDate.has(f.date_compact)) state.flaresByDate.set(f.date_compact, []);
        state.flaresByDate.get(f.date_compact).push(f);
      }
    } catch {
      state.flaresData = null;
    }

    state.crawledMonths = new Set(state.coverage.crawled_months || []);
    for (const d of state.coverage.days) {
      state.daysByCompact.set(d.date_compact, d);
    }

    els.footerMeta.textContent = `${state.coverage.total_days} days indexed · Updated ${state.coverage.generated_utc}`;

    const latestCompact = state.coverage.days[state.coverage.days.length - 1]?.date_compact;
    const hash = parseHashParams();
    state.currentDate =
      hash.date && state.daysByCompact.has(hash.date) ? hash.date : latestCompact;
    if (hash.span && ["1", "3", "7"].includes(hash.span)) state.spanDays = Number(hash.span);
    if (hash.det && ["SDD1", "SDD2"].includes(hash.det)) state.detector = hash.det;
    if (hash.rebin && ["1m", "30s", "10s", "1s"].includes(hash.rebin)) state.cadence = hash.rebin;
    if (hash.scale && ["log", "linear"].includes(hash.scale)) state.yScale = hash.scale;
    if (hash.gti === "0") state.showGti = false;
    if (hash.goes === "0") state.showGoes = false;
    if (hash.fmarks === "0") state.showFlareMarkers = false;
    if (hash.start && hash.end) {
      const sMs = parsePlotlyUtcMs(hash.start);
      const eMs = parsePlotlyUtcMs(hash.end);
      if (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs) {
        state.zoomRange = [sMs, eMs];
      }
    }

    els.datePicker.value = toDmyDate(state.currentDate);
    els.spanSelect.value = String(state.spanDays);
    els.detSelect.value = state.detector;
    els.cadenceSelect.value = state.cadence;
    els.scaleSelect.value = state.yScale;
    els.toggleGti.checked = state.showGti;
    els.toggleGoes.checked = state.showGoes;
    els.toggleFlareMarkers.checked = state.showFlareMarkers;
    updateDayButtons();

    document.querySelectorAll(".nav-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    // Global close for calendar popover
    document.addEventListener("click", (ev) => {
      if (
        !els.calPopover.classList.contains("hidden") &&
        !els.calPopover.contains(ev.target) &&
        ev.target !== els.dateCalBtn &&
        !els.dateCalBtn.contains(ev.target) &&
        ev.target !== els.startCalBtn &&
        !els.startCalBtn.contains(ev.target) &&
        ev.target !== els.endCalBtn &&
        !els.endCalBtn.contains(ev.target)
      ) {
        closeCalendarPopover();
      }
    });

    els.dateCalBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const curDc = parseFlexibleDateToCompact(els.datePicker.value) || state.currentDate;
      openCalendarPopover(els.datePicker, curDc, (chosenDc) => {
        els.datePicker.value = toDmyDate(chosenDc);
        handleTypedDatePicker();
      });
    });

    els.datePicker.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") handleTypedDatePicker();
    });
    els.datePicker.addEventListener("change", handleTypedDatePicker);

    els.startCalBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const curMs = parseUserUtcInput(els.startUtInput.value, state.currentDate);
      const curDc = Number.isFinite(curMs)
        ? new Date(curMs).toISOString().slice(0, 10).replace(/-/g, "")
        : state.currentDate;
      const curHm = Number.isFinite(curMs) ? new Date(curMs).toISOString().slice(11, 16) : "00:00";
      openCalendarPopover(els.startUtInput, curDc, (chosenDc) => {
        els.startUtInput.value = `${toDmyDate(chosenDc)} ${curHm}`;
      });
    });

    els.endCalBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const curMs = parseUserUtcInput(els.endUtInput.value, state.currentDate);
      const curDc = Number.isFinite(curMs)
        ? new Date(curMs).toISOString().slice(0, 10).replace(/-/g, "")
        : state.currentDate;
      const curHm = Number.isFinite(curMs) ? new Date(curMs).toISOString().slice(11, 16) : "23:59";
      openCalendarPopover(els.endUtInput, curDc, (chosenDc) => {
        els.endUtInput.value = `${toDmyDate(chosenDc)} ${curHm}`;
      });
    });

    els.prevDayBtn.addEventListener("click", () => {
      const idx = state.coverage.days.findIndex((d) => d.date_compact === state.currentDate);
      if (idx > 0) openDateInPlot(state.coverage.days[idx - 1].date_compact);
    });

    els.nextDayBtn.addEventListener("click", () => {
      const idx = state.coverage.days.findIndex((d) => d.date_compact === state.currentDate);
      if (idx >= 0 && idx < state.coverage.days.length - 1) {
        openDateInPlot(state.coverage.days[idx + 1].date_compact);
      }
    });

    els.spanSelect.addEventListener("change", () => {
      state.spanDays = Number(els.spanSelect.value);
      state.zoomRange = null;
      renderPlot();
    });

    els.applyRangeBtn.addEventListener("click", applyCustomTimeRange);
    [els.startUtInput, els.endUtInput].forEach((inp) => {
      inp.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") applyCustomTimeRange();
      });
    });

    els.detSelect.addEventListener("change", () => {
      state.detector = els.detSelect.value;
      renderPlot();
    });

    els.cadenceSelect.addEventListener("change", () => {
      state.cadence = els.cadenceSelect.value;
      renderPlot();
    });

    els.scaleSelect.addEventListener("change", () => {
      state.yScale = els.scaleSelect.value;
      renderPlot();
    });

    els.toggleGti.addEventListener("change", () => {
      state.showGti = els.toggleGti.checked;
      renderPlot();
    });

    els.toggleGoes.addEventListener("change", () => {
      state.showGoes = els.toggleGoes.checked;
      els.inlineFlaresBox.classList.toggle("hidden", !state.showGoes);
      renderPlot();
    });

    els.toggleFlareMarkers.addEventListener("change", () => {
      state.showFlareMarkers = els.toggleFlareMarkers.checked;
      renderPlot();
    });

    els.resetZoomBtn.addEventListener("click", () => {
      state.zoomRange = null;
      renderPlot();
    });

    els.shareUrlBtn.addEventListener("click", async () => {
      updateHash();
      try {
        await navigator.clipboard.writeText(window.location.href);
        showStatus("Copied shareable link to clipboard.");
        setTimeout(hideStatus, 2500);
      } catch {
        showStatus("URL updated in address bar.");
      }
    });

    els.exportCsvBtn.addEventListener("click", exportVisibleCsv);

    els.exportPngBtn.addEventListener("click", () => {
      if (window.Plotly) {
        Plotly.downloadImage(els.plotContainer, {
          format: "png",
          width: 1400,
          height: 850,
          filename: `solexs_${state.currentDate}_${state.detector}_${state.cadence}`,
        });
      }
    });

    els.catalogTable.querySelectorAll("th[data-sort]").forEach((th) => {
      th.addEventListener("click", () => {
        const key = th.dataset.sort;
        if (state.sortKey === key) state.sortAsc = !state.sortAsc;
        else {
          state.sortKey = key;
          state.sortAsc = true;
        }
        renderCatalogTable();
      });
    });

    renderCoverageView();
    if (hash.tab === "coverage" || hash.tab === "about") {
      switchTab(hash.tab);
    }
    await renderPlot();
  }

  window.addEventListener("DOMContentLoaded", init);
})();
