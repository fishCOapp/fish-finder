/* app.js — CO Fishing Recommender (safe, minimal, works on Netlify)
   - Loads refs JSON (waters, flows, crowds, hatches, shops)
   - Gets geolocation (fallback to Denver if blocked)
   - Renders species filters, map pins, Best Day banner, and Top Picks
   - Filters by max drive time and selected species
*/

(() => {
  // ---------- DOM helpers ----------
  const $ = (id) => document.getElementById(id);
  const on = (el, ev, fn) => el.addEventListener(ev, fn);

  // ---------- State ----------
  const state = {
    refs: { waters: [], flows: {}, crowds: {}, shops: {} },
    pos: { lat: 39.7392, lng: -104.9903, label: "Denver (fallback)" }, // fallback
    speciesSelected: new Set(), // empty = all
    map: null,
    markers: null
  };

  // ---------- Boot when DOM ready ----------
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
  
  // Add a "Set location manually" button and map-click mode
const controls = document.querySelector(".controls");
if (controls) {
  const btn = document.createElement("button");
  btn.id = "setLocationBtn";
  btn.textContent = "Set location manually";
  btn.style.marginLeft = "8px";
  controls.appendChild(btn);

  let picking = false;
  btn.addEventListener("click", () => {
    picking = !picking;
    btn.textContent = picking ? "Click map to set location…" : "Set location manually";
    if (!state.map) return;
    const once = (e) => {
      if (!picking) return;
      const { lat, lng } = e.latlng;
      state.pos = { lat, lng, label: "Manual pin" };
      picking = false;
      btn.textContent = "Set location manually";
      runAndRender();
      state.map.off("click", once);
    };
    state.map.on("click", once);
  });
}


  async function init() {
    // Wire controls
    on($("refreshBtn"), "click", main);

    // Build species box placeholder (will fill after loading refs)
    $("speciesBox").innerHTML =
      `<strong>Target species:</strong> <div class="group" id="speciesGroup"></div>`;

    // Leaflet map
    setupMap();

    // Load reference data, then run
    await loadRefs();
    renderSpeciesFilters();
    await main();
  }

  // ---------- Map ----------
  function setupMap() {
    if (!window.L) return;
    state.map = L.map("map", { scrollWheelZoom: true });
    const tiles = L.tileLayer(
      "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
      { attribution: "&copy; OpenStreetMap contributors" }
    );
    tiles.addTo(state.map);
    state.map.setView([39.7392, -104.9903], 7); // CO view
    state.markers = L.markerClusterGroup ? L.markerClusterGroup() : L.layerGroup();
    state.map.addLayer(state.markers);
  }

  function resetMarkers() {
    if (!state.map || !state.markers) return;
    if (state.markers.clearLayers) state.markers.clearLayers();
    else {
      state.map.removeLayer(state.markers);
      state.markers = L.layerGroup().addTo(state.map);
    }
  }

  // ---------- Load refs (defensive) ----------
  async function fetchJSON(path, fallback) {
    try {
      const res = await fetch(path, { cache: "no-store" });
      if (!res.ok) throw new Error(`${path} -> ${res.status}`);
      return await res.json();
    } catch (e) {
      console.warn("Missing/invalid", path, e);
      return fallback;
    }
  }

  async function loadRefs() {
    const w = await fetchJSON("/refs/waters_index.json", { waters: [] });
    const f = await fetchJSON("/refs/flows_by_season.json", { flows: [] });
    const c = await fetchJSON("/refs/crowd_model.json", { waters: [] });
    const h = await fetchJSON("/refs/hatch_calendar.json", { calendar: [] }); // not used yet, but loaded for future
    const s = await fetchJSON("/refs/shops_index.json", { sources: [] });

    // Normalize into maps we use later
    state.refs.waters = (w.waters || []).filter(Boolean);
    state.refs.flows = {};
    (f.flows || []).forEach(x => { state.refs.flows[x.water_id] = x; });
    state.refs.crowds = {};
    (c.waters || []).forEach(x => { state.refs.crowds[x.water_id] = x; });
    state.refs.shops = {};
    (s.sources || []).forEach(x => { state.refs.shops[x.id] = x; });
  }

  // ---------- Geolocation ----------
  async function getLocation() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve(null);
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          label: "Your location"
        }),
        () => resolve(null),
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 }
      );
    });
  }

  // ---------- UI: species filters ----------
  function allSpecies() {
    const s = new Set();
    state.refs.waters.forEach(w => (w.species || []).forEach(x => s.add(x)));
    return Array.from(s).sort();
  }

  function renderSpeciesFilters() {
    const group = $("speciesGroup");
    if (!group) return;

    group.innerHTML = ""; // clear
    const speciesList = allSpecies();
    if (speciesList.length === 0) {
      group.innerHTML = `<em>No species data in refs.</em>`;
      return;
    }

    // "Any" toggle
    const anyId = "sp_any";
    const anyLabel = document.createElement("label");
    anyLabel.innerHTML = `<input type="checkbox" id="${anyId}" checked> <span>Any</span>`;
    group.appendChild(anyLabel);
    $("sp_any").addEventListener("change", (e) => {
      if (e.target.checked) {
        // Clear specific selections
        state.speciesSelected.clear();
        group.querySelectorAll('input[type="checkbox"]').forEach(cb => {
          if (cb.id !== anyId) cb.checked = false;
        });
      }
      runAndRender();
    });

    // Specific toggles
    speciesList.forEach(sp => {
      const id = "sp_" + sp.replace(/\s+/g, "_").toLowerCase();
      const label = document.createElement("label");
      label.innerHTML = `<input type="checkbox" id="${id}" value="${sp}"> <span>${sp}</span>`;
      group.appendChild(label);
      on(label.querySelector("input"), "change", (e) => {
        const v = e.target.value;
        if (e.target.checked) state.speciesSelected.add(v);
        else state.speciesSelected.delete(v);
        // If any specific is checked, turn off "Any"
        const any = $(anyId);
        if (state.speciesSelected.size > 0) any.checked = false;
        else any.checked = true;
        runAndRender();
      });
    });
  }

  // ---------- Core ----------
  async function main() {
    // Get or refresh location
    const got = await getLocation();
    if (got) state.pos = got;

    // Run ranking + render
    runAndRender();
  }

  function runAndRender() {
    const maxMins = clamp(Number($("maxMins").value || 120), 10, 300);
    const mph = clamp(Number($("avgMph").value || 45), 10, 80);

    // Rank waters
    const ranked = rankWaters(state.refs.waters, state.pos, maxMins, mph);

    // Best day banner (simple heuristic for now)
    renderBestDayBanner();

    // Cards + map
    renderResults(ranked);
    plotMarkers(ranked, state.pos);
  }

  function clamp(n, lo, hi) {
    if (Number.isNaN(n)) return lo;
    return Math.max(lo, Math.min(hi, n));
  }

  // Haversine distance in miles
  function distanceMiles(a, b) {
    const toRad = (d) => (d * Math.PI) / 180;
    const R = 3958.8;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const lat1 = toRad(a.lat);
    const lat2 = toRad(b.lat);
    const h =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function rankWaters(waters, pos, maxMins, mph) {
    const selected = state.speciesSelected;
    const hasFilter = selected.size > 0;

    const items = waters.map(w => {
      const miles = (w.lat && w.lng) ? distanceMiles(pos, {lat: w.lat, lng: w.lng}) : Infinity;
      const mins = (miles / mph) * 60;

      // Species match bonus
      const sp = w.species || [];
      const matches = hasFilter ? sp.some(s => selected.has(s)) : true;

      // Crowd penalty (if available)
      const crowd = state.refs.crowds[w.id];
      const baseline = crowd?.baseline?.index ?? 0.55; // 0.35 low .. 0.75 high
      const crowdPenalty = (baseline - 0.55) * 2.0; // -0.4..+0.4

      // Flow band nudge (if available) — very light until full model wired
      const flow = state.refs.flows[w.id];
      const flowNudge = flow ? 0.1 : 0;

      // Simple fishability score base: 6, +/- factors (0..10 scale)
      let score = 6.0 + flowNudge - crowdPenalty;
      if (matches) score += 0.8; else score -= 0.8;

      // Keep tidy
      score = Math.max(0, Math.min(10, Number(score.toFixed(1))));

      return {
        id: w.id, name: w.name, basin: w.basin, type: w.type,
        lat: w.lat, lng: w.lng, species: sp, shop_ids: w.shop_ids || [],
        miles: Number(miles.toFixed(1)), mins: Math.round(mins), score
      };
    });

    // Filter by drive time + species
    const filtered = items.filter(x => x.mins <= maxMins && (hasFilter ? x.score >= 0 && true : true))
                          .sort((a,b) => b.score - a.score);

    return filtered.slice(0, 60); // keep UI snappy
  }

  // ---------- Renderers ----------
  function renderBestDayBanner() {
    const el = $("bestDayBox");
    if (!el) return;

    // Show the next two weekends; pick the cooler, less-windy looking day *placeholder*
    // (We’ll wire true forecast later)
    const days = nextTwoWeekendDays();
    const items = days.map(d => {
      const label = d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
      return `<span class="chip">${label}</span>`;
    }).join(" ");

    el.innerHTML = `
      <div class="best">
        <div>Using your location: <strong>${state.pos.label}</strong></div>
        <div>Next two weekends: ${items}</div>
        <div class="hint">Tip: click Refresh after allowing location for dialed results.</div>
      </div>
    `;
  }

  function nextTwoWeekendDays() {
    const out = [];
    const d = new Date();
    for (let i=0; i<21 && out.length<4; i++) {
      const t = new Date(d.getTime() + i*86400000);
      const dow = t.getDay();
      if (dow === 6 || dow === 0) out.push(t); // Sat/Sun
    }
    return out.slice(0,4);
  }

  function renderResults(list) {
    const box = $("results");
    if (!box) return;
  
    if (!list || list.length === 0) {
      box.innerHTML = `<div class="empty">No waters within your drive time and filters. Try raising minutes or clearing species.</div>`;
      return;
    }
  
    box.innerHTML = list.slice(0,12).map(item => {
      const shops = (item.shop_ids || []).map(id => state.refs.shops[id]).filter(Boolean);
      const bestLink = shops.find(s => s.report_url)?.report_url || shops[0]?.website || "#";
      const shopsLine = shops.map(s => `<a href="${s.report_url || s.website || '#'}" target="_blank" rel="noopener">${escapeHTML(s.name)}</a>`).join(" • ");
  
      return `
        <article class="card">
          <header>
            <h3><a href="${bestLink}" target="_blank" rel="noopener">${escapeHTML(item.name)}</a></h3>
            <div class="sub">${escapeHTML(item.basin || item.type || "")} • ${item.miles} mi (${item.mins} min)</div>
          </header>
          <div class="score"><span>${item.score}</span> / 10</div>
          <div class="row"><strong>Species:</strong> <span>${(item.species || []).join(", ") || "—"}</span></div>
          ${shopsLine ? `<div class="row"><strong>Reports:</strong> ${shopsLine}</div>` : ``}
        </article>
      `;
    }).join("");
  }
  

  function plotMarkers(list, pos) {
    if (!state.map || !state.markers) return;
    resetMarkers();

    // user dot
    if (pos && isFinite(pos.lat) && isFinite(pos.lng)) {
      L.circleMarker([pos.lat, pos.lng], { radius: 6 }).addTo(state.markers)
        .bindPopup(pos.label || "You");
      state.map.setView([pos.lat, pos.lng], 8);
    }

    list.forEach(x => {
      if (!isFinite(x.lat) || !isFinite(x.lng)) return;
      const m = L.marker([x.lat, x.lng]);
      m.bindPopup(`<strong>${escapeHTML(x.name)}</strong><br>${x.miles} mi • ${x.mins} min<br>Score: ${x.score}/10`);
      state.markers.addLayer(m);
    });
  }

  // ---------- Utils ----------
  function escapeHTML(str) {
    return String(str || "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }
})();
