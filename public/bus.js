'use strict';

/*
 * Public bus tracker.
 *
 * The server sends the published schedule plus a server timestamp. The browser
 * keeps a clock offset to that timestamp and interpolates the coach along the
 * configured route every animation frame, so a refresh — or a second device —
 * lands on the same live position. No random motion, no local timer as the
 * source of progress.
 */

const $ = (selector) => document.querySelector(selector);

const els = {
  form: $('#bus-search'),
  q: $('#bus-q'),
  submit: $('#bus-search-submit'),
  reset: $('#bus-reset'),
  status: $('#bus-search-status'),
  results: $('#bus-results'),
  routes: $('#bus-routes'),
  refresh: $('#bus-refresh'),
  empty: $('#bus-empty'),
  panel: $('#track-panel'),
  code: $('#track-code'),
  title: $('#track-title'),
  route: $('#track-route'),
  chip: $('#track-status'),
  map: $('#bus-map'),
  caption: $('#map-caption'),
  progress: $('#metric-progress'),
  progressBar: $('#track-progress'),
  remaining: $('#metric-remaining'),
  next: $('#metric-next'),
  nextEta: $('#metric-next-eta'),
  arrival: $('#metric-arrival'),
  arrivalNote: $('#metric-arrival-note'),
  stage: $('#track-stage'),
  delay: $('#track-delay'),
  operatorLogo: $('#operator-logo'),
  operatorName: $('#operator-name'),
  operatorCode: $('#operator-code'),
  operatorDetails: $('#operator-details'),
  busCode: $('#bus-code'),
  busPlate: $('#bus-plate'),
  busDetails: $('#bus-details'),
  scheduleTitle: $('#schedule-title'),
  scheduleMeta: $('#schedule-meta'),
  timeline: $('#stop-timeline'),
  clock: $('#track-clock')
};

const state = {
  journeys: [],
  selectedId: null,
  detail: null,
  map: null,
  layers: null,
  geometry: null,
  clockOffset: 0,
  pollTimer: null,
  frame: null,
  lastPaint: 0,
  lastStatus: '',
  loading: false,
  searchParams: new URLSearchParams()
};

const DEFAULT_TIMEZONE = 'Europe/London';

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[character]));

const pad = (value) => String(value).padStart(2, '0');

function formatClock(value, timeZone = DEFAULT_TIMEZONE) {
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hour12: false
  }).format(instant);
}

function formatDate(value, timeZone = DEFAULT_TIMEZONE) {
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone, weekday: 'short', day: '2-digit', month: 'short'
  }).format(instant);
}

function zoneAbbreviation(value, timeZone = DEFAULT_TIMEZONE) {
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) return 'UTC';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', timeZoneName: 'short'
  }).formatToParts(instant);
  return parts.find((part) => part.type === 'timeZoneName')?.value || 'UTC';
}

function formatDuration(minutes) {
  if (minutes === null || minutes === undefined || !Number.isFinite(Number(minutes))) return '—';
  const total = Math.max(0, Math.round(Number(minutes)));
  if (total < 1) return 'Arriving';
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  if (!hours) return `${mins} min`;
  return `${hours}h ${pad(mins)}m`;
}

function setSearchStatus(message, isError = false) {
  els.status.textContent = message;
  if (isError) els.status.dataset.state = 'error';
  else delete els.status.dataset.state;
}

async function api(url) {
  const response = await fetch(url, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || 'The schedule desk could not complete that request.');
    error.status = response.status;
    throw error;
  }
  return payload;
}

/* ------------------------------------------------------------------ */
/* Geometry (mirrors the server so the two agree)                      */
/* ------------------------------------------------------------------ */

const toRad = (degrees) => (degrees * Math.PI) / 180;

function distanceKm(from, to) {
  const dLat = toRad(to[0] - from[0]);
  const dLng = toRad(to[1] - from[1]);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(from[0])) * Math.cos(toRad(to[0])) * Math.sin(dLng / 2) ** 2;
  return 6371.0088 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function buildGeometry(path) {
  const points = Array.isArray(path) ? path.filter((point) => Array.isArray(point) && point.length >= 2) : [];
  if (points.length < 2) return null;
  const cumulative = [0];
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    total += distanceKm(points[index - 1], points[index]);
    cumulative.push(total);
  }
  if (!(total > 0.05)) return null;
  return { points, cumulative, total };
}

function bearingBetween(from, to) {
  const dLng = toRad(to[1] - from[1]);
  const y = Math.sin(dLng) * Math.cos(toRad(to[0]));
  const x = Math.cos(toRad(from[0])) * Math.sin(toRad(to[0]))
    - Math.sin(toRad(from[0])) * Math.cos(toRad(to[0])) * Math.cos(dLng);
  return (Math.atan2(y, x) * 180) / Math.PI;
}

function positionAt(geometry, fraction) {
  if (!geometry) return null;
  const target = Math.min(1, Math.max(0, fraction)) * geometry.total;
  const { points, cumulative } = geometry;
  let index = 1;
  while (index < points.length && cumulative[index] < target) index += 1;
  if (index >= points.length) {
    const last = points[points.length - 1];
    return { lat: last[0], lng: last[1], bearing: bearingBetween(points[points.length - 2], last) };
  }
  const start = points[index - 1];
  const end = points[index];
  const span = cumulative[index] - cumulative[index - 1];
  const ratio = span > 0 ? (target - cumulative[index - 1]) / span : 0;
  return {
    lat: start[0] + (end[0] - start[0]) * ratio,
    lng: start[1] + (end[1] - start[1]) * ratio,
    bearing: bearingBetween(start, end)
  };
}

function pathUntil(geometry, fraction) {
  if (!geometry) return [];
  const target = Math.min(1, Math.max(0, fraction)) * geometry.total;
  const output = [geometry.points[0]];
  for (let index = 1; index < geometry.points.length; index += 1) {
    if (geometry.cumulative[index] <= target) {
      output.push(geometry.points[index]);
      continue;
    }
    const start = geometry.points[index - 1];
    const end = geometry.points[index];
    const span = geometry.cumulative[index] - geometry.cumulative[index - 1];
    const ratio = span > 0 ? Math.max(0, (target - geometry.cumulative[index - 1]) / span) : 0;
    output.push([start[0] + (end[0] - start[0]) * ratio, start[1] + (end[1] - start[1]) * ratio]);
    break;
  }
  return output;
}

/* ------------------------------------------------------------------ */
/* Search and results                                                  */
/* ------------------------------------------------------------------ */

function readFilters() {
  const data = new FormData(els.form);
  const params = new URLSearchParams();
  for (const [key, value] of data.entries()) {
    const trimmed = String(value || '').trim();
    if (trimmed) params.set(key, trimmed);
  }
  return params;
}

function writeUrl(params, journeyId) {
  const next = new URLSearchParams();
  for (const [key, value] of params.entries()) next.set(key, value);
  if (journeyId) next.set('journey', journeyId);
  const query = next.toString();
  history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}`);
}

async function runSearch({ autoSelect = true, quiet = false } = {}) {
  const params = readFilters();
  state.searchParams = params;
  if (!quiet) {
    setSearchStatus('Reading published departures…');
    els.results.innerHTML = '<p class="bus-loading">Loading scheduled journeys…</p>';
  }
  const started = performance.now();
  try {
    const payload = await api(`/api/bus/search?${params.toString()}`);
    state.journeys = payload.journeys || [];
    const rtt = Math.max(0, performance.now() - started);
    state.clockOffset = Date.parse(payload.serverTime) - (Date.now() - rtt / 2);
    renderResults();
    setSearchStatus(state.journeys.length
      ? `${state.journeys.length} published journey${state.journeys.length === 1 ? '' : 's'} · times shown in local time`
      : 'No published journeys match those filters.');

    const stillListed = state.journeys.some((journey) => journey.id === state.selectedId);
    if (!stillListed && autoSelect && state.journeys.length) {
      const preferred = state.journeys.find((journey) => journey.status === 'in_transit')
        || state.journeys.find((journey) => journey.status === 'scheduled')
        || state.journeys[0];
      await selectJourney(preferred.id, { scroll: false });
    } else if (!state.journeys.length) {
      closeJourney();
    }
  } catch (error) {
    if (!quiet) {
      els.results.innerHTML = `<p class="bus-empty-state" data-state="error">${esc(error.message)}</p>`;
      setSearchStatus(error.message, true);
    }
  }
}

function renderResults() {
  if (!state.journeys.length) {
    els.results.innerHTML = '<p class="bus-empty-state">No journeys match this search. Try a bus registration, operator, route code, terminal or clear the date.</p>';
    return;
  }
  els.results.innerHTML = state.journeys.map((journey) => {
    const selected = journey.id === state.selectedId;
    const logo = journey.companyLogo
      ? `<img src="${esc(journey.companyLogo)}" alt="">`
      : esc((journey.companyName || '?').slice(0, 2).toUpperCase());
    const progress = Math.max(0, Math.min(100, Number(journey.progressPct) || 0));
    return `<button type="button" class="journey-card${selected ? ' is-selected' : ''}" data-journey="${esc(journey.id)}" data-status="${esc(journey.status)}" aria-pressed="${selected}">
      <span class="journey-card-top">
        <span class="journey-card-operator"><span class="journey-logo">${logo}</span><span>${esc(journey.companyName)}</span></span>
        <span class="status-chip" data-status="${esc(journey.status)}">${esc(journey.statusLabel)}</span>
      </span>
      <span class="journey-card-route"><span>${esc(journey.origin)}</span><i>→</i><span>${esc(journey.destination)}</span></span>
      <span class="journey-card-meta">
        <span>${esc(journey.routeCode || 'Route')} · ${esc(journey.routeName || '')}</span>
        <span>${esc(formatClock(journey.departureAt, journey.timezone))} → ${esc(formatClock(journey.arrivalAt, journey.timezone))}</span>
        <span>${esc(journey.busCode)} · ${esc(journey.registration)}</span>
      </span>
      <span class="journey-card-bottom">
        <span class="journey-card-progress">
          <span>${journey.status === 'cancelled' ? 'Cancelled' : journey.delayed ? `Delayed ${journey.delayMinutes} min` : `${progress.toFixed(0)}% complete`}${journey.nextStopName ? ` · next ${esc(journey.nextStopName)}` : ''}</span>
          <span class="journey-card-bar"><i style="width:${journey.status === 'cancelled' ? 0 : progress}%"></i></span>
        </span>
        <span class="journey-card-action">${selected ? 'Tracking' : 'Track'}</span>
      </span>
    </button>`;
  }).join('');
}

els.results.addEventListener('click', (event) => {
  const card = event.target.closest('[data-journey]');
  if (!card) return;
  selectJourney(card.dataset.journey);
});

/* ------------------------------------------------------------------ */
/* Journey detail and map                                              */
/* ------------------------------------------------------------------ */

function closeJourney() {
  state.selectedId = null;
  state.detail = null;
  state.geometry = null;
  state.lastStatus = '';
  if (state.pollTimer) window.clearInterval(state.pollTimer);
  state.pollTimer = null;
  els.panel.hidden = true;
  els.empty.hidden = false;
  renderResults();
  writeUrl(state.searchParams, null);
}

async function selectJourney(id, { scroll = true } = {}) {
  if (!id) return;
  state.selectedId = id;
  els.empty.hidden = true;
  els.panel.hidden = false;
  els.panel.dataset.status = 'scheduled';
  if (scroll) {
    els.panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  setSearchStatus('Loading the published schedule for this journey…');
  renderResults();
  try {
    const detail = await api(`/api/bus/journeys/${encodeURIComponent(id)}`);
    applyDetail(detail, { rebuildMap: true });
    setSearchStatus(`${state.journeys.length} published journey${state.journeys.length === 1 ? '' : 's'} · times shown in local time`);
    writeUrl(state.searchParams, id);
    startPolling();
  } catch (error) {
    closeJourney();
    setSearchStatus(error.message, true);
    if (error.status === 404) runSearch({ autoSelect: false, quiet: true });
  }
}

function applyDetail(payload, { rebuildMap = false } = {}) {
  const journey = payload.journey;
  state.detail = payload;
  state.geometry = buildGeometry(journey.path);
  const receivedAt = Date.now();
  state.clockOffset = Date.parse(payload.serverTime) - receivedAt;
  state.lastStatus = journey.status;

  els.panel.dataset.status = journey.status;
  els.chip.dataset.status = journey.status;
  els.chip.textContent = journey.statusLabel;
  els.code.textContent = journey.code;
  els.title.textContent = `${journey.origin} → ${journey.destination}`;
  els.route.textContent = [
    journey.company?.name,
    journey.route?.code ? `${journey.route.code} · ${journey.route.name}` : null,
    `${journey.distanceTotalKm || 0} km`
  ].filter(Boolean).join(' · ');

  els.operatorName.textContent = journey.company?.name || '—';
  els.operatorCode.textContent = journey.company
    ? `${journey.company.code || ''}${journey.company.abbreviation ? ` · ${journey.company.abbreviation}` : ''}`
    : '—';
  els.operatorLogo.innerHTML = journey.company?.logo
    ? `<img src="${esc(journey.company.logo)}" alt="">`
    : esc((journey.company?.name || '—').slice(0, 2).toUpperCase());
  els.operatorDetails.innerHTML = [
    journey.company?.phone ? `<div><dt>Phone</dt><dd>${esc(journey.company.phone)}</dd></div>` : '',
    journey.company?.email ? `<div><dt>Email</dt><dd><a href="mailto:${esc(journey.company.email)}">${esc(journey.company.email)}</a></dd></div>` : '',
    journey.company?.address ? `<div><dt>Office</dt><dd>${esc(journey.company.address)}</dd></div>` : '',
    journey.company?.website ? `<div><dt>Web</dt><dd>${esc(journey.company.website)}</dd></div>` : ''
  ].filter(Boolean).join('') || '<div><dt>Contact</dt><dd>Held by the operator desk</dd></div>';

  els.busCode.textContent = journey.bus?.code || '—';
  els.busPlate.textContent = journey.bus?.registration || '—';
  els.busDetails.innerHTML = [
    `<div><dt>Vehicle</dt><dd>${esc(journey.bus?.type || '—')}</dd></div>`,
    `<div><dt>Capacity</dt><dd>${journey.bus?.capacity ? `${esc(journey.bus.capacity)} seats` : '—'}</dd></div>`,
    `<div><dt>Status</dt><dd>${esc((journey.bus?.availability || '—').replace('_', ' '))}</dd></div>`,
    `<div><dt>Direction</dt><dd>${esc(journey.origin)} → ${esc(journey.destination)}</dd></div>`
  ].join('');

  const lastStop = journey.stops?.[journey.stops.length - 1];
  els.scheduleTitle.textContent = `${journey.stops?.length || 0} scheduled stops`;
  els.scheduleMeta.textContent = [
    journey.route?.operatingDays?.length ? journey.route.operatingDays.join(' · ') : null,
    lastStop?.distanceFromStartKm ? `${lastStop.distanceFromStartKm} km` : null
  ].filter(Boolean).join(' · ') || '—';

  renderTimeline(journey);
  updateDelay(journey);
  paint(journey, Date.now() + state.clockOffset, { force: true });

  if (rebuildMap) buildMap(journey);
  updateStatusChip(journey);
}

function renderTimeline(journey) {
  const stops = journey.stops || [];
  if (!stops.length) {
    els.timeline.innerHTML = '<li class="bus-empty-state">No stops are configured for this route.</li>';
    return;
  }
  const timeZone = journey.timezone || DEFAULT_TIMEZONE;
  els.timeline.innerHTML = stops.map((stop, index) => {
    const last = index === stops.length - 1;
    return `<li class="stop-item" data-stop="${esc(stop.id)}" data-state="${esc(stop.status)}">
      <span class="stop-dot" aria-hidden="true"></span>
      <span class="stop-name">
        <strong>${esc(stop.name)}${index === 0 ? '<span class="stop-badge">Departure</span>' : last ? '<span class="stop-badge">Destination</span>' : ''}</strong>
        <span>${esc(stop.address || stop.city || '')}${stop.distanceFromStartKm !== null && stop.distanceFromStartKm !== undefined ? ` · ${stop.distanceFromStartKm} km` : ''}</span>
      </span>
      <span class="stop-times">
        <b>${esc(formatClock(stop.arrivalAt, timeZone))}</b>
        <span>${last ? 'arrival' : `depart ${esc(formatClock(stop.departureAt, timeZone))}`}</span>
      </span>
    </li>`;
  }).join('');
}

function updateDelay(journey) {
  if (journey.delayed && journey.delayMinutes) {
    els.delay.hidden = false;
    els.delay.textContent = `Delayed by ${journey.delayMinutes} minutes${journey.delayReason ? ` — ${journey.delayReason}` : ''}. The schedule below is the revised timetable.`;
  } else {
    els.delay.hidden = true;
    els.delay.textContent = '';
  }
}

function updateStatusChip(journey) {
  els.chip.dataset.status = journey.status;
  els.chip.textContent = journey.statusLabel;
  els.panel.dataset.status = journey.status;
}

function stopStatesAt(journey, now) {
  const stops = journey.stops || [];
  return stops.map((stop, index) => {
    const last = index === stops.length - 1;
    const arrival = Date.parse(stop.arrivalAt);
    const departure = Date.parse(stop.departureAt);
    let status = 'upcoming';
    if (journey.status === 'completed') status = 'completed';
    else if (journey.status === 'cancelled') status = 'upcoming';
    else if (Number.isFinite(departure) && now >= departure) status = 'completed';
    else if (Number.isFinite(arrival) && now >= arrival) status = 'current';
    return { stop, last, status, arrival, departure };
  });
}

function nextStopAt(journey, now) {
  if (journey.status === 'cancelled' || journey.status === 'invalid') return null;
  if (journey.status === 'completed') return null;
  const entries = stopStatesAt(journey, now);
  return entries.find((entry) => Number.isFinite(entry.arrival) && entry.arrival > now) || null;
}

/* ------------------------------- map ------------------------------ */

function buildMap(journey) {
  if (!window.L) {
    els.map.innerHTML = '<p class="bus-empty-state" data-state="error">The map library could not load. The schedule panel remains accurate.</p>';
    return;
  }
  if (!state.map) {
    state.map = L.map(els.map, {
      zoomControl: true,
      scrollWheelZoom: false,
      attributionControl: true,
      minZoom: 3
    });
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'
    }).addTo(state.map);
  }

  if (state.layers) {
    for (const layer of state.layers) state.map.removeLayer(layer);
  }
  const layers = [];
  const geometry = state.geometry;
  const path = (geometry?.points || journey.path || []).map((point) => [point[0], point[1]]);

  if (path.length >= 2) {
    layers.push(L.polyline(path, {
      color: '#7d8883', weight: 3, opacity: 0.65, dashArray: '6 7', lineCap: 'round'
    }).addTo(state.map));
    const completed = L.polyline(pathUntil(geometry, journey.progress || 0), {
      color: '#0e5a4e', weight: 4, opacity: 0.95, lineCap: 'round'
    }).addTo(state.map);
    layers.push(completed);
    state.completedLine = completed;
  }

  const timeZone = journey.timezone || DEFAULT_TIMEZONE;
  const stops = journey.stops || [];
  stops.forEach((stop, index) => {
    const last = index === stops.length - 1;
    if (index === 0 || last) {
      layers.push(L.marker([stop.lat, stop.lng], {
        icon: L.divIcon({
          className: 'terminal-wrap',
          html: `<span class="terminal-marker${last ? ' is-end' : ''}"></span>`,
          iconSize: [14, 14],
          iconAnchor: [7, 7]
        }),
        keyboard: false
      }).bindTooltip(`${index === 0 ? 'Departure' : 'Destination'} · ${stop.name}`, { direction: 'top', offset: [0, -8] }).addTo(state.map));
      return;
    }
    layers.push(L.marker([stop.lat, stop.lng], {
      icon: L.divIcon({
        className: 'stop-wrap',
        html: `<span class="stop-marker" data-marker-stop="${esc(stop.id)}">${index + 1}</span>`,
        iconSize: [20, 20],
        iconAnchor: [10, 10]
      }),
      keyboard: false,
      zIndexOffset: 200
    }).bindTooltip(`${stop.name} · ${formatClock(stop.arrivalAt, timeZone)}`, { direction: 'top', offset: [0, -10] }).addTo(state.map));
  });

  const initial = journey.position || (path.length ? { lat: path[0][0], lng: path[0][1], bearing: 0 } : null);
  if (initial) {
    const marker = L.marker([initial.lat, initial.lng], {
      icon: L.divIcon({
        className: 'bus-icon-wrap',
        html: `<span class="bus-marker" id="bus-marker"><span class="bus-marker__glyph" id="bus-glyph"><svg viewBox="0 0 24 24" fill="none"><path d="M5 17V6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5V17M4 11h16M7 17v2M17 17v2M7.5 14h.01M16.5 14h.01" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></span></span>`,
        iconSize: [38, 38],
        iconAnchor: [19, 19]
      }),
      zIndexOffset: 1000,
      keyboard: false
    }).addTo(state.map);
    marker.bindTooltip(`${journey.bus?.code || 'Bus'} · live position`, { direction: 'top', offset: [0, -20] });
    layers.push(marker);
    state.busMarker = marker;
    state.busElement = marker.getElement();
  }

  state.layers = layers;
  const bounds = path.length >= 2 ? L.latLngBounds(path) : null;
  if (bounds) {
    state.map.fitBounds(bounds.pad(0.14), { animate: false, maxZoom: 12 });
  } else if (initial) {
    state.map.setView([initial.lat, initial.lng], 9);
  }
  state.map.invalidateSize();
  state.mapReady = true;
}

/* ----------------------------- painting ---------------------------- */

function paint(journey, now, { force = false } = {}) {
  if (!journey) return;
  const departure = Date.parse(journey.departureAt);
  const arrival = Date.parse(journey.arrivalAt);
  const valid = Number.isFinite(departure) && Number.isFinite(arrival) && arrival > departure;
  const cancelled = journey.status === 'cancelled';
  const explicitComplete = journey.status === 'completed' || journey.confirmed;
  let progress = 0;
  if (valid && !cancelled) {
    progress = Math.min(1, Math.max(0, (now - departure) / (arrival - departure)));
  }
  if (explicitComplete) progress = 1;

  let status = journey.status;
  let label = journey.statusLabel;
  if (valid && !cancelled && !explicitComplete) {
    if (now >= arrival) {
      status = 'completed';
      label = journey.confirmed ? 'ARRIVAL CONFIRMED' : 'SCHEDULE COMPLETE · AWAITING CONFIRMATION';
    } else if (now >= departure) {
      status = 'in_transit';
      label = journey.delayed ? 'IN TRANSIT · DELAYED' : 'IN TRANSIT';
    } else {
      status = 'scheduled';
      label = journey.delayed ? 'SCHEDULED · DELAYED' : 'SCHEDULED';
    }
    if (status !== state.lastStatus) {
      state.lastStatus = status;
      els.chip.dataset.status = status;
      els.chip.textContent = label;
      els.panel.dataset.status = status;
      if (status === 'in_transit') loadResultsQuietly();
    }
  } else if (journey.status === 'invalid') {
    label = 'SCHEDULE UNAVAILABLE';
  }

  const position = progress > 0 || cancelled || status === 'completed'
    ? positionAt(state.geometry, progress)
    : (state.geometry?.points?.[0] ? { lat: state.geometry.points[0][0], lng: state.geometry.points[0][1], bearing: 0 } : journey.position);

  if (state.busMarker && position) {
    state.busMarker.setLatLng([position.lat, position.lng]);
    const glyph = document.getElementById('bus-glyph');
    if (glyph) glyph.style.transform = `rotate(${Math.round(position.bearing)}deg)`;
    const element = state.busMarker.getElement()?.querySelector('.bus-marker');
    if (element) {
      element.classList.toggle('is-parked', status === 'scheduled' || journey.status === 'completed');
      element.classList.toggle('is-cancelled', cancelled);
    }
  }
  if (state.completedLine) {
    state.completedLine.setLatLngs(pathUntil(state.geometry, progress));
  }

  const dueForText = force || performance.now() - state.lastPaint > 400;
  if (!dueForText) {
    renderStopStates(journey, now, status);
    return;
  }
  state.lastPaint = performance.now();

  const pct = Math.round(progress * 1000) / 10;
  els.progress.textContent = cancelled ? 'Cancelled' : `${pct.toFixed(1).replace('.0', '')}%`;
  els.progressBar.setAttribute('aria-valuenow', String(Math.round(pct)));
  els.progressBar.querySelector('span').style.width = `${pct}%`;
  els.remaining.textContent = cancelled
    ? '—'
    : status === 'completed'
      ? 'Complete'
      : status === 'scheduled'
        ? formatDuration(Math.ceil((departure - now) / 60000))
        : formatDuration(Math.max(0, Math.ceil((arrival - now) / 60000)));
  if (status === 'scheduled' && !cancelled) {
    els.remaining.previousElementSibling.textContent = 'Departs in';
  } else {
    els.remaining.previousElementSibling.textContent = 'Remaining';
  }

  const next = nextStopAt(journey, now);
  if (cancelled) {
    els.next.textContent = 'Journey cancelled';
    els.nextEta.textContent = 'No further stops';
    els.stage.textContent = journey.cancelReason
      ? `Cancelled by the operator — ${journey.cancelReason}`
      : journey.stage;
  } else if (journey.status === 'invalid') {
    els.next.textContent = '—';
    els.nextEta.textContent = 'Schedule unavailable';
    els.stage.textContent = journey.stage || 'This journey has no usable schedule.';
  } else if (status === 'completed') {
    els.next.textContent = 'Destination reached';
    els.nextEta.textContent = journey.destination;
    els.stage.textContent = journey.confirmed
      ? `Arrival confirmed at ${journey.destination}.`
      : `Published arrival time at ${journey.destination} has passed; the operator has not yet confirmed arrival.`;
  } else if (status === 'scheduled') {
    els.next.textContent = journey.stops?.[0]?.name || journey.origin;
    els.nextEta.textContent = `Departure ${formatClock(journey.departureAt, journey.timezone || DEFAULT_TIMEZONE)}`;
    els.stage.textContent = `Awaiting scheduled departure from ${journey.origin}. The coach is shown at its departure terminal.`;
  } else {
    els.next.textContent = next ? next.stop.name : `Approaching ${journey.destination}`;
    els.nextEta.textContent = next ? `Next ${formatClock(next.stop.arrivalAt, journey.timezone || DEFAULT_TIMEZONE)}` : '—';
    els.stage.textContent = next ? `In transit · en route to ${next.stop.name}` : `In transit · approaching ${journey.destination}`;
  }

  const timeZone = journey.timezone || DEFAULT_TIMEZONE;
  els.arrival.textContent = formatClock(journey.arrivalAt, timeZone);
  els.arrivalNote.textContent = journey.confirmed
    ? 'Arrival confirmed'
    : journey.delayed
      ? `Revised · +${journey.delayMinutes} min`
      : `Scheduled · ${formatDate(journey.arrivalAt, timeZone)}`;
  els.caption.textContent = cancelled
    ? 'Journey cancelled · no live movement'
    : journey.status === 'invalid'
      ? 'Schedule unavailable · position not available'
      : `Live position · ${formatClock(now, timeZone)} ${zoneAbbreviation(now, timeZone)}`;
  els.clock.textContent = `${formatClock(now, timeZone)} ${zoneAbbreviation(now, timeZone)} · auto-refresh`;
  renderStopStates(journey, now, status);
}

function renderStopStates(journey, now, status) {
  const entries = stopStatesAt(journey, now);
  const next = nextStopAt(journey, now);
  const completedJourney = status === 'completed';
  for (const entry of entries) {
    const element = els.timeline.querySelector(`[data-stop="${entry.stop.id}"]`);
    if (!element) continue;
    let visual = entry.status;
    if (completedJourney) visual = 'completed';
    if (status === 'cancelled' || status === 'invalid') visual = 'upcoming';
    if (next && next.stop.id === entry.stop.id && !completedJourney) visual = 'next';
    element.dataset.state = visual;

    const marker = document.querySelector(`[data-marker-stop="${entry.stop.id}"]`);
    if (marker) {
      marker.classList.toggle('is-done', visual === 'completed');
      marker.classList.toggle('is-next', visual === 'next');
    }
  }
}

function tick() {
  if (!state.detail?.journey) return;
  paint(state.detail.journey, Date.now() + state.clockOffset);
  state.frame = requestAnimationFrame(tick);
}

function startPolling() {
  if (state.pollTimer) window.clearInterval(state.pollTimer);
  state.pollTimer = window.setInterval(refreshDetail, 20_000);
  if (state.frame) cancelAnimationFrame(state.frame);
  state.frame = requestAnimationFrame(tick);
}

async function refreshDetail() {
  if (!state.selectedId) return;
  try {
    const payload = await api(`/api/bus/journeys/${encodeURIComponent(state.selectedId)}`);
    if (payload.journey.id !== state.selectedId) return;
    const previousStatus = state.detail?.journey?.status;
    const previousStops = JSON.stringify(state.detail?.journey?.stopTimes || state.detail?.journey?.stops?.map((stop) => [stop.arrivalAt, stop.departureAt]));
    state.detail = payload;
    state.clockOffset = Date.parse(payload.serverTime) - Date.now();
    const nextStops = JSON.stringify(payload.journey.stopTimes || payload.journey.stops?.map((stop) => [stop.arrivalAt, stop.departureAt]));
    const structureChanged = previousStops !== nextStops || previousStatus !== payload.journey.status;
    if (structureChanged) {
      applyDetail(payload, { rebuildMap: false });
    } else {
      state.detail.journey = payload.journey;
      updateStatusChip(payload.journey);
      updateDelay(payload.journey);
      paint(payload.journey, Date.now() + state.clockOffset, { force: true });
    }
  } catch (error) {
    if (error.status === 404) {
      closeJourney();
      setSearchStatus('That journey is no longer published. Choose another departure.', true);
    }
  }
}

function loadResultsQuietly() {
  runSearch({ autoSelect: false, quiet: true }).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* Routes directory                                                    */
/* ------------------------------------------------------------------ */

async function loadRoutes() {
  try {
    const payload = await api('/api/bus/network');
    const routes = payload.routes || [];
    if (!routes.length) {
      els.routes.innerHTML = '<p class="bus-empty-state">No routes are published yet.</p>';
      return;
    }
    els.routes.innerHTML = routes.map((route) => `
      <button type="button" class="route-card" data-route="${esc(route.code)}" title="Show buses on ${esc(route.name)}">
        <span>
          <strong>${esc(route.origin)} → ${esc(route.destination)}</strong>
          <small>${esc(route.name)} · ${esc(route.operator)} · ${esc(route.distanceKm)} km · ${esc(formatDuration(route.durationMin))}</small>
          ${route.stops?.length ? `<small class="route-stops">Stops: ${esc(route.stops.map((stop) => stop.name).join(' → '))}</small>` : ''}
        </span>
        <span class="route-code">${esc(route.code)}</span>
      </button>`).join('');
  } catch (error) {
    els.routes.innerHTML = `<p class="bus-empty-state" data-state="error">${esc(error.message)}</p>`;
  }
}

els.routes.addEventListener('click', (event) => {
  const card = event.target.closest('[data-route]');
  if (!card) return;
  els.form.reset();
  els.q.value = card.dataset.route;
  runSearch({ autoSelect: true });
});

/* ------------------------------------------------------------------ */
/* Form wiring                                                         */
/* ------------------------------------------------------------------ */

els.form.addEventListener('submit', (event) => {
  event.preventDefault();
  runSearch({ autoSelect: true });
});

els.reset.addEventListener('click', () => {
  els.form.reset();
  state.selectedId = null;
  closeJourney();
  runSearch({ autoSelect: true });
});

els.refresh.addEventListener('click', () => {
  runSearch({ autoSelect: false, quiet: false });
  if (state.selectedId) refreshDetail();
});

document.querySelectorAll('#bus-q, [name="from"], [name="to"], [name="operator"]').forEach((input) => {
  let timer = null;
  input.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => runSearch({ autoSelect: true, quiet: true }), 480);
  });
});

document.querySelectorAll('[name="date"]').forEach((input) => {
  input.addEventListener('change', () => runSearch({ autoSelect: true }));
});

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

function boot() {
  const params = new URLSearchParams(location.search);
  for (const field of ['q', 'from', 'to', 'operator', 'date']) {
    if (params.get(field)) {
      const input = els.form.elements[field];
      if (input) input.value = params.get(field);
    }
  }
  loadRoutes();
  const journeyId = params.get('journey');
  if (journeyId) {
    els.results.innerHTML = '<p class="bus-loading">Resuming the selected journey…</p>';
    state.searchParams = readFilters();
    state.selectedId = journeyId;
    selectJourney(journeyId, { scroll: false })
      .then(() => runSearch({ autoSelect: false, quiet: true }))
      .catch(() => runSearch({ autoSelect: true }));
  } else {
    runSearch({ autoSelect: true });
  }
}

boot();
