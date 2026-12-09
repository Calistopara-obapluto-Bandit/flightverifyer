'use strict';

/* Bus management console. Talks only to the authenticated admin API. */
(() => {
  const $ = (selector) => document.querySelector(selector);
  const desk = document.getElementById('bus-desk');
  if (!desk) return;

  const els = {
    status: $('#bus-admin-status'),
    stats: $('#bus-stats'),
    panel: $('#bus-admin-panel'),
    refresh: $('#bus-admin-refresh')
  };

  const state = {
    data: null,
    tab: 'journeys',
    editor: null,
    action: null,
    images: { company: '', bus: '' },
    routeStopIds: [],
    routePath: [],
    routeMap: null,
    stopMap: null,
    journeyStopTimes: null,
    filter: '',
    statusFilter: 'all'
  };

  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[character]));

  const nf = (value) => Number(value || 0).toLocaleString('en-GB');

  async function api(url, options = {}) {
    const response = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        Accept: 'application/json',
        ...options.headers
      }
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload.error || 'The bus console could not complete that request.');
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  function setStatus(message, type = '') {
    els.status.textContent = message;
    if (type) els.status.dataset.state = type;
    else delete els.status.dataset.state;
  }

  const TIMEZONE_CHOICES = [
    'America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix',
    'America/Los_Angeles', 'Europe/London', 'Europe/Bristol', 'Europe/Manchester'
  ];

  function localParts(value, timeZone) {
    const instant = new Date(value);
    if (Number.isNaN(instant.getTime())) return { date: '', time: '' };
    const date = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(instant);
    const time = new Intl.DateTimeFormat('en-GB', {
      timeZone, hour: '2-digit', minute: '2-digit', hour12: false
    }).format(instant);
    return { date, time };
  }

  function localLabel(value, timeZone) {
    const instant = new Date(value);
    if (Number.isNaN(instant.getTime())) return '—';
    return new Intl.DateTimeFormat('en-GB', {
      timeZone, weekday: 'short', day: '2-digit', month: 'short',
      hour: '2-digit', minute: '2-digit', hour12: false
    }).format(instant);
  }

  function zoneOffsetMs(timeZone, instant) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(instant).reduce((acc, part) => { acc[part.type] = part.value; return acc; }, {});
    const asUTC = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      Number(parts.hour) % 24, Number(parts.minute), Number(parts.second));
    return asUTC - instant.getTime();
  }


  function durationLabel(minutes) {
    const total = Math.max(0, Math.round(Number(minutes) || 0));
    const hours = Math.floor(total / 60);
    const mins = total % 60;
    return hours ? `${hours}h ${String(mins).padStart(2, '0')}m` : `${mins}m`;
  }

  function companyOf(id) {
    return state.data?.companies.find((company) => company.id === id) || null;
  }

  function routeOf(id) {
    return state.data?.routes.find((route) => route.id === id) || null;
  }

  function stopOf(id) {
    return state.data?.stops.find((stop) => stop.id === id) || null;
  }

  function busOf(id) {
    return state.data?.buses.find((bus) => bus.id === id) || null;
  }

  function toneForStatus(status) {
    if (status === 'in_transit') return 'teal';
    if (status === 'scheduled') return 'signal';
    if (status === 'cancelled') return 'muted';
    if (status === 'invalid') return 'amber';
    return 'muted';
  }

  /* ------------------------------------------------------------------ */
  /* Loading                                                             */
  /* ------------------------------------------------------------------ */

  async function refresh(message) {
    setStatus('Reading the bus network…');
    try {
      state.data = await api('/api/admin/bus/overview');
      renderStats();
      renderPanel();
      setStatus(message || `Bus network loaded · ${state.data.storage === 'postgres' ? 'Postgres' : 'local file'} storage · server clock ${localLabel(state.data.serverTime, 'UTC')}`, 'ok');
      window.setTimeout(() => {
        if (els.status.dataset.state === 'ok') setStatus(`Bus network loaded · ${state.data.storage === 'postgres' ? 'Postgres' : 'local file'} storage · last checked ${localLabel(state.data.serverTime, 'UTC')}`);
      }, 4000);
    } catch (error) {
      if (error.status === 401) {
        setStatus('Sign in to manage the bus network.');
        return;
      }
      setStatus(error.message, 'error');
      els.panel.innerHTML = `<p class="bus-admin-placeholder">${esc(error.message)}</p>`;
    }
  }

  function renderStats() {
    const stats = state.data.stats;
    const cards = [
      ['Total buses', stats.totalBuses],
      ['Active buses', stats.activeBuses],
      ['Transport companies', stats.totalCompanies],
      ['Total routes', stats.totalRoutes],
      ['Total bus stops', stats.totalStops],
      ['Active journeys', stats.activeJourneys, 'teal'],
      ['Delayed journeys', stats.delayedJourneys, 'amber'],
      ['Cancelled journeys', stats.cancelledJourneys, 'signal']
    ];
    els.stats.innerHTML = cards.map(([label, value, tone]) => `
      <dl class="bus-stat"${tone ? ` data-tone="${tone}"` : ''}>
        <dt>${esc(label)}</dt>
        <dd>${nf(value)}</dd>
      </dl>`).join('');
  }

  function renderPanel() {
    if (!state.data) return;
    if (state.tab === 'passengers') renderPassengers();
    else if (state.tab === 'companies') renderCompanies();
    else if (state.tab === 'buses') renderBuses();
    else if (state.tab === 'routes') renderRoutes();
    else if (state.tab === 'stops') renderStops();
    else if (state.tab === 'activity') renderActivity();
    else renderJourneys();
  }

  function toolbar(extra, searchLabel, placeholder, showNew = true) {
    const newLabel = state.tab === 'buses' ? 'bus' : state.tab === 'companies' ? 'company' : state.tab === 'routes' ? 'route' : state.tab === 'stops' ? 'stop' : 'journey';
    return `<div class="bus-admin-toolbar">
      <label class="grow">${esc(searchLabel)}<input type="search" data-bus-filter placeholder="${esc(placeholder)}" value="${esc(state.filter)}"></label>
      ${extra}
      ${showNew ? `<button type="button" class="btn btn-primary btn-small" data-new="${esc(state.tab)}">New ${newLabel}</button>` : ''}
    </div>`;
  }

  function table(headers, rows, emptyMessage) {
    return `<div class="table-wrap">
      <table class="records-table bus-table" data-bus-table>
        <thead><tr>${headers.map((header) => `<th>${esc(header)}</th>`).join('')}</tr></thead>
        <tbody>${rows.length ? rows.join('') : `<tr><td colspan="${headers.length}" class="table-empty">${esc(emptyMessage)}</td></tr>`}</tbody>
      </table>
    </div>`;
  }

  /* ------------------------------------------------------------------ */
  /* Companies                                                           */
  /* ------------------------------------------------------------------ */

  function renderCompanies() {
    const companies = state.data.companies;
    const rows = companies.map((company) => {
      const buses = state.data.buses.filter((bus) => bus.companyId === company.id).length;
      const routes = state.data.routes.filter((route) => route.companyId === company.id).length;
      const search = `${company.name} ${company.code} ${company.phone} ${company.email} ${company.address}`.toLowerCase();
      return `<tr data-search="${esc(search)}">
        <td><div class="operator-head" style="margin:0;gap:8px">
          <span class="operator-logo" style="width:30px;height:30px;font-size:0.52rem">${company.logo ? `<img src="${esc(company.logo)}" alt="">` : esc((company.name || '?').slice(0, 2).toUpperCase())}</span>
          <span><b class="cell-strong">${esc(company.name)}</b><small>${esc(company.abbreviation || company.code)}</small></span>
        </div></td>
        <td class="mono">${esc(company.code)}</td>
        <td>${esc(company.phone || '—')}<small>${esc(company.email || '')}</small></td>
        <td>${esc(company.address || '—')}</td>
        <td class="mono">${buses} buses · ${routes} routes</td>
        <td><span class="bus-pill" data-tone="${company.active !== false ? 'teal' : 'muted'}">${company.active !== false ? 'Active' : 'Inactive'}</span></td>
        <td><div class="row-actions">
          <button type="button" class="mini-button" data-edit="company" data-id="${esc(company.id)}">Edit</button>
          <button type="button" class="mini-button danger" data-delete="company" data-id="${esc(company.id)}">Delete</button>
        </div></td>
      </tr>`;
    });
    els.panel.innerHTML = `
      ${state.editor?.type === 'company' ? formHtml('company') : ''}
      ${toolbar('', 'Search companies', 'Name, code, phone…')}
      ${table(['Company', 'Code', 'Contact', 'Address', 'Assigned', 'Status', 'Actions'], rows, 'No transport companies registered yet.')}`;
    bindImages();
  }

  /* ------------------------------------------------------------------ */
  /* Buses                                                               */
  /* ------------------------------------------------------------------ */

  function renderBuses() {
    const rows = state.data.buses.map((bus) => {
      const company = companyOf(bus.companyId);
      const search = `${bus.code} ${bus.registration} ${bus.type} ${company?.name || ''} ${bus.availability}`.toLowerCase();
      return `<tr data-search="${esc(search)}">
        <td><b class="cell-strong">${esc(bus.code)}</b><small>${esc(bus.registration)}</small></td>
        <td>${esc(company?.name || '—')}</td>
        <td>${esc(bus.type)}<small>${esc(bus.capacity)} seats</small></td>
        <td><span class="bus-pill" data-tone="${bus.availability === 'available' ? 'teal' : bus.availability === 'maintenance' ? 'amber' : 'muted'}">${esc((bus.availability || 'available').replace('_', ' '))}</span></td>
        <td><span class="bus-pill" data-tone="${bus.active !== false ? 'teal' : 'muted'}">${bus.active !== false ? 'Active' : 'Inactive'}</span></td>
        <td><div class="row-actions">
          <button type="button" class="mini-button" data-edit="bus" data-id="${esc(bus.id)}">Edit</button>
          <button type="button" class="mini-button danger" data-delete="bus" data-id="${esc(bus.id)}">Delete</button>
        </div></td>
      </tr>`;
    });
    els.panel.innerHTML = `
      ${state.editor?.type === 'bus' ? formHtml('bus') : ''}
      ${toolbar('', 'Search buses', 'Bus number, registration, company…')}
      ${table(['Bus', 'Company', 'Vehicle', 'Availability', 'Status', 'Actions'], rows, 'No buses registered yet.')}`;
    bindImages();
  }

  /* ------------------------------------------------------------------ */
  /* Stops                                                               */
  /* ------------------------------------------------------------------ */

  function renderStops() {
    const rows = state.data.stops.map((stop) => {
      const onRoutes = state.data.routes.filter((route) => (route.stopIds || []).includes(stop.id)).length;
      const search = `${stop.name} ${stop.code} ${stop.address} ${stop.city}`.toLowerCase();
      return `<tr data-search="${esc(search)}">
        <td><b class="cell-strong">${esc(stop.name)}</b><small>${esc(stop.code)} · ${esc(stop.city || '')}</small></td>
        <td>${esc(stop.address || '—')}</td>
        <td class="mono">${esc(stop.lat)}, ${esc(stop.lng)}</td>
        <td class="mono">${onRoutes} route${onRoutes === 1 ? '' : 's'}</td>
        <td><span class="bus-pill" data-tone="${stop.active !== false ? 'teal' : 'muted'}">${stop.active !== false ? 'Active' : 'Inactive'}</span></td>
        <td><div class="row-actions">
          <button type="button" class="mini-button" data-edit="stop" data-id="${esc(stop.id)}">Edit</button>
          <button type="button" class="mini-button danger" data-delete="stop" data-id="${esc(stop.id)}">Delete</button>
        </div></td>
      </tr>`;
    });
    els.panel.innerHTML = `
      ${state.editor?.type === 'stop' ? formHtml('stop') : ''}
      ${toolbar('', 'Search stops', 'Terminal, city, address…')}
      ${table(['Stop', 'Address', 'Coordinates', 'Routes', 'Status', 'Actions'], rows, 'No bus stops configured yet.')}
      <p class="bus-admin-foot"><span>Coordinates are stored as latitude / longitude (WGS84).</span><span>Stop schedule times come from each journey.</span></p>`;
    bindStopMap();
  }

  /* ------------------------------------------------------------------ */
  /* Routes                                                              */
  /* ------------------------------------------------------------------ */

  function renderRoutes() {
    const rows = state.data.routes.map((route) => {
      const company = companyOf(route.companyId);
      const stops = (route.stopIds || []).map(stopOf).filter(Boolean);
      const search = `${route.code} ${route.name} ${company?.name || ''} ${stops.map((stop) => stop.name).join(' ')}`.toLowerCase();
      return `<tr data-search="${esc(search)}">
        <td><b class="cell-strong">${esc(route.name)}</b><small>${esc(route.code)} · ${stops.length} stops</small></td>
        <td>${esc(company?.name || '—')}</td>
        <td>${esc(stops[0]?.name || '—')}<small>→ ${esc(stops[stops.length - 1]?.name || '—')}</small></td>
        <td class="mono">${esc(route.distanceKm)} km<small>${esc(durationLabel(route.durationMin))}</small></td>
        <td class="mono">${esc((route.operatingDays || []).join(' '))}<small>${esc(route.operatingStart)}–${esc(route.operatingEnd)}</small></td>
        <td><span class="bus-pill" data-tone="${route.active !== false ? 'teal' : 'muted'}">${route.active !== false ? 'Active' : 'Inactive'}</span></td>
        <td><div class="row-actions">
          <button type="button" class="mini-button" data-edit="route" data-id="${esc(route.id)}">Edit</button>
          <button type="button" class="mini-button danger" data-delete="route" data-id="${esc(route.id)}">Delete</button>
        </div></td>
      </tr>`;
    });
    els.panel.innerHTML = `
      ${state.editor?.type === 'route' ? formHtml('route') : ''}
      ${toolbar('', 'Search routes', 'Route name, number, terminal…')}
      ${table(['Route', 'Operator', 'Terminals', 'Distance', 'Operating', 'Status', 'Actions'], rows, 'No routes created yet.')}
      <p class="bus-admin-foot"><span>${state.data.routes.length} routes · ${state.data.stops.length} stops available</span><span>Route geometry drives the public map</span></p>`;
    bindRouteBuilder();
  }

  /* ------------------------------------------------------------------ */
  /* Journeys                                                            */
  /* ------------------------------------------------------------------ */

  function renderJourneys() {
    const rows = state.data.journeys.map((journey) => {
      const company = companyOf(journey.companyId);
      const bus = busOf(journey.busId);
      const route = routeOf(journey.routeId);
      const view = journey.state || {};
      const search = `${journey.code} ${company?.name || ''} ${bus?.code || ''} ${bus?.registration || ''} ${route?.code || ''} ${journey.origin} ${journey.destination} ${journey.status}`.toLowerCase();
      const progress = Math.max(0, Math.min(100, Number(view.progressPct) || 0));
      const viewStatus = view.status || journey.status;
      const delayedNow = Boolean(journey.delayed || view.delayed);
      return `<tr data-search="${esc(search)}" data-status="${esc(viewStatus)}" data-delayed="${delayedNow}">
        <td><b class="cell-strong mono">${esc(journey.code)}</b><small>${esc(company?.name || '—')}</small></td>
        <td>${esc(bus?.code || '—')}<small>${esc(bus?.registration || '')} · ${esc(bus?.type || '')}</small></td>
        <td>${esc(route?.code || '—')}<small>${esc(journey.origin)} → ${esc(journey.destination)}</small></td>
        <td class="mono">${esc(localLabel(journey.departureAt, route?.timezone || 'Europe/London'))}<small>arr ${esc(localLabel(journey.arrivalAt, route?.timezone || 'Europe/London'))}</small></td>
        <td class="bus-progress-cell">
          <span class="bus-pill" data-tone="${toneForStatus(view.status)}">${esc(view.statusLabel || journey.status)}</span>
          <div class="bus-progress-bar"><i style="width:${journey.status === 'cancelled' ? 0 : progress}%"></i></div>
          <small>${journey.status === 'cancelled' ? 'Cancelled' : `${progress.toFixed(0)}% · ${esc(view.nextStop?.name || '—')}`}</small>
        </td>
        <td><span class="bus-pill" data-tone="${journey.publicVisible !== false ? 'teal' : 'muted'}">${journey.publicVisible !== false ? 'Public' : 'Hidden'}</span></td>
        <td><div class="row-actions">
          <a class="mini-button" href="/bus/${encodeURIComponent(journey.id)}" target="_blank" rel="noopener">Track</a>
          <button type="button" class="mini-button" data-edit="journey" data-id="${esc(journey.id)}">Edit</button>
          <button type="button" class="mini-button" data-action-journey="delay" data-id="${esc(journey.id)}">Delay</button>
          <button type="button" class="mini-button" data-action-journey="cancel" data-id="${esc(journey.id)}">Cancel</button>
          <button type="button" class="mini-button" data-action-journey="complete" data-id="${esc(journey.id)}">Confirm arrival</button>
          <button type="button" class="mini-button" data-action-journey="visibility" data-id="${esc(journey.id)}" data-visible="${journey.publicVisible !== false ? 'false' : 'true'}">${journey.publicVisible !== false ? 'Hide' : 'Publish'}</button>
          <button type="button" class="mini-button danger" data-delete="journey" data-id="${esc(journey.id)}">Delete</button>
        </div></td>
      </tr>`;
    });
    els.panel.innerHTML = `
      ${state.editor?.type === 'journey' ? formHtml('journey') : ''}
      ${actionHtml()}
      ${toolbar(`<label>Status<select data-journey-status>
          <option value="all"${state.statusFilter === 'all' ? ' selected' : ''}>All states</option>
          <option value="in_transit"${state.statusFilter === 'in_transit' ? ' selected' : ''}>In transit</option>
          <option value="scheduled"${state.statusFilter === 'scheduled' ? ' selected' : ''}>Scheduled</option>
          <option value="delayed"${state.statusFilter === 'delayed' ? ' selected' : ''}>Delayed</option>
          <option value="completed"${state.statusFilter === 'completed' ? ' selected' : ''}>Completed</option>
          <option value="cancelled"${state.statusFilter === 'cancelled' ? ' selected' : ''}>Cancelled</option>
        </select></label>`, 'Search journeys', 'Journey code, bus, route, terminal…')}
      ${table(['Journey', 'Bus', 'Route', 'Schedule (local)', 'Progress', 'Visibility', 'Actions'], rows, 'No journeys published yet.')}
      <p class="bus-admin-foot"><span>${state.data.stats.activeJourneys} in transit · ${state.data.stats.upcomingJourneys} upcoming · ${state.data.stats.delayedJourneys} delayed</span><span>Public positions follow these timetables</span></p>`;
    bindJourneyTimes();
  }

  async function renderPassengers() {
    els.panel.innerHTML = '<p class="bus-admin-placeholder">Loading passenger bookings…</p>';
    let bookings = [];
    try {
      const payload = await api('/api/admin/bus/bookings');
      bookings = payload.bookings || [];
    } catch (error) {
      els.panel.innerHTML = `<p class="bus-admin-placeholder">${esc(error.message)}</p>`;
      return;
    }
    const query = state.filter.trim().toLowerCase();
    const filtered = bookings.filter((booking) => {
      if (!query) return true;
      const haystack = `${booking.reference} ${booking.passengerName} ${booking.seat} ${booking.journeyCode}`.toLowerCase();
      return haystack.includes(query);
    });
    const activeBookings = bookings.filter((booking) => booking.cancelled !== true);
    const paidBookings = activeBookings.filter((booking) => booking.paymentStatus === 'paid');
    const boardedBookings = activeBookings.filter((booking) => booking.boardingStatus === 'boarded');
    const collected = activeBookings.reduce((sum, booking) => (
      booking.paymentStatus === 'paid' || booking.paymentStatus === 'partial'
        ? sum + Number(booking.amountPaid || 0)
        : sum
    ), 0);
    const outstanding = activeBookings.reduce((sum, booking) => (
      booking.paymentStatus === 'pending' || booking.paymentStatus === 'partial'
        ? sum + Math.max(0, Number(booking.ticketPrice || 0) - Number(booking.amountPaid || 0))
        : sum
    ), 0);
    const currency = activeBookings[0]?.currency || 'USD';
    const money = (value) => {
      try {
        return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 2 }).format(Number(value) || 0);
      } catch {
        return `${currency} ${Number(value || 0).toFixed(2)}`;
      }
    };
    const rowHtml = filtered.map((booking) => {
      const journey = booking.journey;
      const paymentTone = booking.paymentStatus === 'paid' ? 'teal' : booking.paymentStatus === 'partial' ? 'amber' : 'muted';
      const boardingTone = booking.boardingStatus === 'boarded' ? 'teal' : 'signal';
      return `<tr data-search="${esc(`${booking.reference} ${booking.passengerName} ${booking.seat}`.toLowerCase())}">
        <td><b class="cell-strong mono">${esc(booking.reference)}</b><small>${esc(booking.passengerName)}</small></td>
        <td>${esc(journey ? `${journey.origin} → ${journey.destination}` : booking.journeyCode)}<small>${esc(journey ? localLabel(journey.departureAt, journey.timezone || 'Europe/London') : '')}</small></td>
        <td class="mono">${esc(booking.seat || '—')}</td>
        <td><span class="bus-pill" data-tone="${paymentTone}">${esc(booking.paymentStatus)}</span><small>${esc(booking.currency || 'USD')} ${Number(booking.amountPaid || 0).toFixed(2)} / ${Number(booking.ticketPrice || 0).toFixed(2)}</small></td>
        <td><span class="bus-pill" data-tone="${boardingTone}">${esc(booking.boardingStatus === 'boarded' ? 'Boarded' : 'Not boarded')}</span></td>
        <td><div class="row-actions">
          <button type="button" class="mini-button" data-passenger-action="payment" data-id="${esc(booking.id)}">Record payment</button>
          <button type="button" class="mini-button" data-passenger-action="view" data-id="${esc(booking.id)}" data-token="${esc(booking.qrToken)}">Print pass</button>
          <button type="button" class="mini-button" data-passenger-action="board" data-id="${esc(booking.id)}"${booking.paymentStatus !== 'paid' || booking.boardingStatus === 'boarded' ? ' disabled' : ''}>Mark as Boarded</button>
          <button type="button" class="mini-button" data-passenger-action="correct" data-id="${esc(booking.id)}"${booking.boardingStatus !== 'boarded' ? ' disabled' : ''}>Correct</button>
          <button type="button" class="mini-button danger" data-passenger-action="cancel" data-id="${esc(booking.id)}">Cancel</button>
        </div></td>
      </tr>`;
    });
    const journeyOptions = (state.data?.journeys || []).map((journey) =>
      `<option value="${esc(journey.id)}">${esc(journey.code)} · ${esc(journey.origin)} → ${esc(journey.destination)}</option>`).join('');
    els.panel.innerHTML = `
      <dl class="bus-bookings-summary" aria-label="Passenger booking summary">
        <div><dt>Total bookings</dt><dd>${nf(bookings.length)}<span class="mono-note">${nf(activeBookings.length)} active</span></dd></div>
        <div><dt>Paid bookings</dt><dd>${nf(paidBookings.length)}<span class="mono-note">${nf(activeBookings.length - paidBookings.length)} awaiting payment</span></dd></div>
        <div><dt>Passengers boarded</dt><dd>${nf(boardedBookings.length)}<span class="mono-note">${nf(Math.max(0, paidBookings.length - boardedBookings.length))} ready to board</span></dd></div>
        <div><dt>Collected</dt><dd>${esc(money(collected))}<span class="mono-note">${esc(money(outstanding))} outstanding</span></dd></div>
      </dl>
      <form id="booking-payment-form" class="bus-editor">
        <div class="editor-head">
          <h3 class="records-title" style="font-size:1.05rem">New booking and payment</h3>
          <p>Create the passenger record and confirm the payment</p>
        </div>
        <p class="bus-tab-note">A boarding pass is issued only after the payment status is set to <b>Paid</b>.</p>
        <div class="editor-grid">
          <label>Journey<select name="journeyId" required>${journeyOptions}</select></label>
          <label>Passenger name<input name="passengerName" required></label>
          <label>Phone<input name="passengerPhone"></label>
          <label>Country code<select name="passengerPhoneCountry"><option value="US">US (+1)</option><option value="GB">United Kingdom (+44)</option><option value="UA">Ukraine (+380)</option></select></label>
          <label>Email<input name="passengerEmail" type="email"></label>
          <label>Seat<input name="seat"></label>
          <label>Ticket price<input name="ticketPrice" type="number" step="0.01" min="0" required></label>
          <label>Currency<input name="currency" value="USD" maxlength="3"></label>
          <label>Payment method<select name="paymentMethod"><option value="cash">Cash</option><option value="bank_transfer">Bank transfer</option><option value="card">Card</option><option value="other">Other</option></select></label>
          <label>Amount received<input name="amountPaid" type="number" step="0.01" min="0" value="0"></label>
          <label>Payment status<select name="paymentStatus"><option value="pending">Pending</option><option value="paid">Paid</option><option value="partial">Partially paid</option><option value="failed">Failed</option><option value="refunded">Refunded</option></select></label>
          <label>Transaction reference<input name="transactionRef"></label>
          <label>Notes<input name="notes"></label>
        </div>
        <div class="editor-actions">
          <button type="submit" class="primary-button">Create booking and save payment</button>
        </div>
      </form>
      ${toolbar('', 'Search passengers', 'Name, booking reference, seat…', false)}
      ${table(['Passenger / reference', 'Journey', 'Seat', 'Payment', 'Boarding', 'Actions'], rowHtml, 'No passenger bookings yet.')}
      <dialog id="payment-dialog" class="bus-dialog">
        <form id="payment-edit-form" class="bus-editor">
          <div class="editor-head"><h3 class="records-title" style="font-size:1.05rem">Edit payment</h3></div>
          <input type="hidden" name="bookingId">
          <div class="editor-grid">
            <label>Ticket price<input name="ticketPrice" type="number" step="0.01" min="0" required></label>
            <label>Amount received<input name="amountPaid" type="number" step="0.01" min="0" required></label>
            <label>Payment method<select name="paymentMethod"><option value="cash">Cash</option><option value="bank_transfer">Bank transfer</option><option value="card">Card</option><option value="other">Other</option></select></label>
            <label>Payment status<select name="paymentStatus"><option value="pending">Pending</option><option value="paid">Paid</option><option value="partial">Partially paid</option><option value="failed">Failed</option><option value="refunded">Refunded</option></select></label>
            <label>Transaction reference<input name="transactionRef"></label>
            <label>Correction note<input name="note"></label>
          </div>
          <div class="editor-actions">
            <button type="submit" class="primary-button">Save payment</button>
            <button type="button" id="payment-cancel" class="mini-button">Cancel</button>
          </div>
        </form>
      </dialog>
      <p class="bus-admin-foot"><span>${filtered.length} of ${bookings.length} bookings</span><span>Revenue is calculated from confirmed payments</span></p>`;
    const bookingForm = els.panel.querySelector('#booking-payment-form');
    if (bookingForm) {
      bookingForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const data = new FormData(bookingForm);
        try {
          let passengerPhone = data.get('passengerPhone');
          if (passengerPhone) {
            const phoneApi = window.AiroPackPhone;
            if (phoneApi) {
              const result = phoneApi.normalizePhone(passengerPhone, data.get('passengerPhoneCountry'));
              if (!result.valid) throw new Error(result.error);
              passengerPhone = result.formatted;
            }
          }
          const created = await api('/api/admin/bus/bookings', {
            method: 'POST',
            body: JSON.stringify({
              journeyId: data.get('journeyId'),
              passengerName: data.get('passengerName'),
              passengerPhone,
              passengerEmail: data.get('passengerEmail'),
              seat: data.get('seat'),
              ticketPrice: Number(data.get('ticketPrice')),
              currency: data.get('currency'),
              notes: data.get('notes')
            })
          });
          await api(`/api/admin/bus/bookings/${encodeURIComponent(created.booking.id)}/payment`, {
            method: 'PATCH',
            body: JSON.stringify({
              ticketPrice: Number(data.get('ticketPrice')),
              amountPaid: Number(data.get('amountPaid') || 0),
              paymentMethod: data.get('paymentMethod'),
              paymentStatus: data.get('paymentStatus'),
              transactionRef: data.get('transactionRef'),
              note: 'Manual payment entry'
            })
          });
          bookingForm.reset();
          bookingForm.querySelector('[name="currency"]').value = 'USD';
          bookingForm.querySelector('[name="amountPaid"]').value = '0';
          await renderPassengers();
          setStatus('Booking and payment saved.', 'ok');
        } catch (error) {
          setStatus(error.message, 'error');
        }
      });
    }

    const paymentDialog = els.panel.querySelector('#payment-dialog');
    const paymentForm = els.panel.querySelector('#payment-edit-form');
    const paymentCancel = els.panel.querySelector('#payment-cancel');
    if (paymentCancel && paymentDialog) {
      paymentCancel.addEventListener('click', () => paymentDialog.close());
    }
    if (paymentForm && paymentDialog) {
      paymentForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const data = new FormData(paymentForm);
        const id = data.get('bookingId');
        try {
          await api(`/api/admin/bus/bookings/${encodeURIComponent(id)}/payment`, {
            method: 'PATCH',
            body: JSON.stringify({
              ticketPrice: Number(data.get('ticketPrice')),
              amountPaid: Number(data.get('amountPaid')),
              paymentMethod: data.get('paymentMethod'),
              paymentStatus: data.get('paymentStatus'),
              transactionRef: data.get('transactionRef'),
              note: data.get('note')
            })
          });
          paymentDialog.close();
          await renderPassengers();
          setStatus('Payment updated.', 'ok');
        } catch (error) {
          setStatus(error.message, 'error');
        }
      });
    }

    // bind actions
    els.panel.querySelectorAll('[data-passenger-action]').forEach((button) => {
      button.addEventListener('click', async () => {
        const id = button.dataset.id;
        const action = button.dataset.passengerAction;
        try {
          if (action === 'payment') {
            const booking = bookings.find((item) => item.id === id);
            if (!booking || !paymentForm || !paymentDialog) { setStatus('Missing booking or form', 'error'); return; }
            paymentForm.querySelector('[name="bookingId"]').value = booking.id;
            paymentForm.querySelector('[name="ticketPrice"]').value = booking.ticketPrice || 0;
            paymentForm.querySelector('[name="amountPaid"]').value = booking.amountPaid || 0;
            paymentForm.querySelector('[name="paymentMethod"]').value = booking.paymentMethod || 'cash';
            paymentForm.querySelector('[name="paymentStatus"]').value = booking.paymentStatus || 'pending';
            paymentForm.querySelector('[name="transactionRef"]').value = booking.transactionRef || '';
            paymentForm.querySelector('[name="note"]').value = '';
            if (typeof paymentDialog.showModal === 'function') paymentDialog.showModal();
            else paymentDialog.setAttribute('open', 'open');
            return;
          } else if (action === 'board') {
            await api(`/api/admin/bus/bookings/${encodeURIComponent(id)}/board`, { method: 'POST', body: JSON.stringify({}) });
          } else if (action === 'correct') {
            const reason = window.prompt('Reason for correcting this boarding record:');
            if (!reason) return;
            await api(`/api/admin/bus/bookings/${encodeURIComponent(id)}/correct-boarding`, { method: 'POST', body: JSON.stringify({ reason }) });
          } else if (action === 'cancel') {
            const reason = window.prompt('Reason for cancelling this booking:');
            if (!reason) return;
            await api(`/api/admin/bus/bookings/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: JSON.stringify({ reason }) });
          } else if (action === 'view') {
            const token = button.dataset.token;
            const booking = bookings.find((item) => item.id === id);
            const url = `/bus-boarding.html?ref=${encodeURIComponent(booking.reference)}&token=${encodeURIComponent(token)}`;
            window.open(url, '_blank', 'noopener');
          }
          await renderPassengers();
        } catch (error) {
          setStatus(error.message, 'error');
        }
      });
    });
  }

  function renderActivity() {
    els.panel.innerHTML = `
      <div class="records-head" style="margin-bottom:12px">
        <div>
          <p class="eyebrow"><span>06</span> Audit trail</p>
          <h3 class="records-title" style="font-size:1.05rem">Recent administrative changes</h3>
        </div>
        <button type="button" class="btn btn-ghost btn-small" id="bus-audit-refresh">Refresh</button>
      </div>
      <ul class="bus-audit-list">
        ${(state.data.audit || []).length ? state.data.audit.map((entry) => `
          <li><span class="mono">${esc(localLabel(entry.at, 'UTC'))}</span><span><b>${esc(entry.action)}</b> · ${esc(entry.summary)} <span class="mono">(${esc(entry.actor || 'admin')})</span></span></li>`).join('') : '<li>No administrative changes recorded yet.</li>'}
      </ul>
      <p class="bus-admin-foot"><span>${state.data.audit?.length || 0} recent entries · retained in storage</span><span>Every create, edit, delay and status change is logged</span></p>`;
    $('#bus-audit-refresh')?.addEventListener('click', () => refresh('Audit trail refreshed.'));
  }

  /* ------------------------------------------------------------------ */
  /* Tabs and filtering                                                  */
  /* ------------------------------------------------------------------ */

  desk.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-bus-tab]');
    if (tab) {
      state.tab = tab.dataset.busTab;
      state.editor = null;
      state.action = null;
      state.filter = '';
      desk.querySelectorAll('[data-bus-tab]').forEach((button) => {
        const active = button === tab;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      renderPanel();
      return;
    }

    if (event.target.closest('#bus-admin-refresh') || event.target.id === 'bus-admin-refresh') {
      refresh('Bus network refreshed.');
    }
  });

  function applyFilters() {
    const needle = state.filter.trim().toLowerCase();
    desk.querySelectorAll('[data-bus-table] tbody tr[data-search]').forEach((row) => {
      const matchesText = !needle || row.dataset.search.includes(needle);
      let matchesStatus = true;
      if (row.dataset.status) {
        matchesStatus = state.statusFilter === 'all' || row.dataset.status === state.statusFilter;
        if (state.statusFilter === 'delayed') {
          matchesStatus = row.dataset.delayed === 'true'
            && row.dataset.status !== 'completed'
            && row.dataset.status !== 'cancelled';
        }
      }
      row.hidden = !(matchesText && matchesStatus);
    });
  }

  desk.addEventListener('input', (event) => {
    if (event.target.matches('[data-bus-filter]')) {
      state.filter = event.target.value;
      applyFilters();
    }
  });

  desk.addEventListener('change', (event) => {
    if (event.target.matches('[data-journey-status]')) {
      state.statusFilter = event.target.value;
      applyFilters();
    }
  });

  /* ------------------------------------------------------------------ */
  /* Images                                                              */
  /* ------------------------------------------------------------------ */

  function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('That image could not be read.'));
      reader.readAsDataURL(file);
    });
  }

  async function prepareImage(file) {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
      throw new Error('Choose a PNG, JPEG or WebP image.');
    }
    const source = await readAsDataUrl(file);
    const image = await new Promise((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error('That image could not be opened.'));
      element.src = source;
    });
    const scale = Math.min(1, 600 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    let dataUrl = canvas.toDataURL('image/jpeg', 0.74);
    if (dataUrl.length > 700_000) dataUrl = canvas.toDataURL('image/jpeg', 0.56);
    if (dataUrl.length > 700_000) throw new Error('That image is too detailed to store — try a smaller file.');
    return dataUrl;
  }

  function bindImages() {
    desk.querySelectorAll('[data-image-input]').forEach((input) => {
      input.addEventListener('change', async () => {
        const kind = input.dataset.imageInput;
        const file = input.files?.[0];
        if (!file) return;
        const status = desk.querySelector(`[data-image-status="${kind}"]`);
        try {
          const dataUrl = await prepareImage(file);
          state.images[kind] = dataUrl;
          const preview = desk.querySelector(`[data-image-preview="${kind}"]`);
          if (preview) preview.innerHTML = `<img src="${dataUrl}" alt="">`;
          if (status) status.textContent = 'Image ready.';
        } catch (error) {
          if (status) status.textContent = error.message;
        }
      });
    });
    desk.querySelectorAll('[data-image-clear]').forEach((button) => {
      button.addEventListener('click', () => {
        const kind = button.dataset.imageClear;
        state.images[kind] = '';
        const preview = desk.querySelector(`[data-image-preview="${kind}"]`);
        if (preview) preview.textContent = 'No image';
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* Forms                                                               */
  /* ------------------------------------------------------------------ */

  function options(list, selected, label) {
    return list.map((entry) => `<option value="${esc(entry.id)}"${entry.id === selected ? ' selected' : ''}>${esc(label(entry))}</option>`).join('');
  }

  function formShell(type, title, note, body, submitLabel) {
    return `<form class="bus-form" data-form="${type}" novalidate>
      <h3>${esc(title)}</h3>
      <p class="bus-form-note">${esc(note)}</p>
      ${body}
      <div class="bus-form-actions">
        <p class="form-status" data-form-status></p>
        <button type="button" class="btn btn-ghost btn-small" data-form-cancel>Cancel</button>
        <button type="submit" class="btn btn-primary btn-small">${esc(submitLabel)}</button>
      </div>
    </form>`;
  }

  function imageField(kind, value, label) {
    const current = state.images[kind] || value || '';
    return `<div class="image-field">
      <span class="image-preview" data-image-preview="${kind}">${current ? `<img src="${esc(current)}" alt="">` : 'No image'}</span>
      <label>${esc(label)}<input type="file" accept="image/png,image/jpeg,image/webp" data-image-input="${kind}"></label>
      <button type="button" class="mini-button" data-image-clear="${kind}">Remove</button>
      <span class="mono" data-image-status="${kind}"></span>
    </div>`;
  }

  function recordFor(type) {
    if (!state.editor?.id || state.editor.type !== type) return null;
    return state.data[type === 'company' ? 'companies' : type === 'bus' ? 'buses' : type === 'stop' ? 'stops' : type === 'route' ? 'routes' : 'journeys']
      .find((entry) => entry.id === state.editor.id) || null;
  }

  function formHtml(type) {
    const record = recordFor(type);
    if (type === 'company') {
      state.images.company = record?.logo || '';
      state.editor.id = record?.id || null;
      return formShell('company', record ? `Edit ${record.name}` : 'Register transport company',
        'Companies own buses and routes. Logos are stored with the company record.', `
        <div class="bus-form-grid">
          <label class="span-2">Company name<input name="name" required maxlength="90" value="${esc(record?.name || '')}" placeholder="Hudson Coachways"></label>
          <label>Code<input name="code" maxlength="12" value="${esc(record?.code || '')}" placeholder="HUD"></label>
          <label>Short name<input name="abbreviation" maxlength="20" value="${esc(record?.abbreviation || '')}" placeholder="HUD"></label>
          <label>Phone<input name="phone" maxlength="32" value="${esc(record?.phone || '')}" placeholder="+1 (212) 555-0142"></label>
          <label>Country code<select name="phoneCountry">
            <option value="US" selected>United States (+1)</option>
            <option value="GB">United Kingdom (+44)</option>
            <option value="UA">Ukraine (+380)</option>
          </select></label>
          <label>Email<input name="email" type="email" maxlength="120" value="${esc(record?.email || '')}"></label>
          <label class="span-2">Office address<input name="address" maxlength="160" value="${esc(record?.address || '')}"></label>
          <label>Website<input name="website" maxlength="120" value="${esc(record?.website || '')}" placeholder="example.com"></label>
          <label class="checkbox-line"><input type="checkbox" name="active"${record ? (record.active !== false ? ' checked' : '') : ' checked'}> Company is active</label>
        </div>
        ${imageField('company', record?.logo, 'Company logo')}`, record ? 'Save company' : 'Register company');
    }

    if (type === 'bus') {
      state.images.bus = record?.image || '';
      state.editor.id = record?.id || null;
      return formShell('bus', record ? `Edit ${record.code}` : 'Register bus',
        'Bus identification numbers and registration plates must be unique across the fleet.', `
        <div class="bus-form-grid">
          <label>Bus identification<input name="code" maxlength="20" value="${esc(record?.code || '')}" placeholder="BUS-101"></label>
          <label>Vehicle registration<input name="registration" required maxlength="16" value="${esc(record?.registration || '')}" placeholder="NY-4821-AB"></label>
          <label>Transport company<select name="companyId" required>${options(state.data.companies, record?.companyId, (company) => company.name)}</select></label>
          <label>Vehicle type<input name="type" maxlength="60" value="${esc(record?.type || '')}" placeholder="Mercedes-Benz Sprinter"></label>
          <label>Passenger capacity<input name="capacity" type="number" min="1" max="200" value="${esc(record?.capacity || 44)}"></label>
          <label>Availability<select name="availability">
            <option value="available"${record?.availability === 'available' || !record ? ' selected' : ''}>Available</option>
            <option value="in_service"${record?.availability === 'in_service' ? ' selected' : ''}>In service</option>
            <option value="maintenance"${record?.availability === 'maintenance' ? ' selected' : ''}>Maintenance</option>
          </select></label>
          <label class="span-2">Notes<input name="notes" maxlength="160" value="${esc(record?.notes || '')}" placeholder="Assigned to the southern corridor…"></label>
          <label class="checkbox-line"><input type="checkbox" name="active"${record ? (record.active !== false ? ' checked' : '') : ' checked'}> Bus is active</label>
        </div>
        ${imageField('bus', record?.image, 'Bus image')}`, record ? 'Save bus' : 'Register bus');
    }

    if (type === 'stop') {
      state.editor.id = record?.id || null;
      return formShell('stop', record ? `Edit ${record.name}` : 'Add bus stop',
        'Click the map to set coordinates, or type them. Stops are assigned to routes in the route editor.', `
        <div class="bus-form-grid">
          <label class="span-2">Stop name<input name="name" required maxlength="90" value="${esc(record?.name || '')}" placeholder="New York · Port Authority Terminal"></label>
          <label>Stop code<input name="code" maxlength="12" value="${esc(record?.code || '')}" placeholder="NYC-PAB"></label>
          <label class="span-2">Address<input name="address" maxlength="160" value="${esc(record?.address || '')}"></label>
          <label>City<input name="city" maxlength="60" value="${esc(record?.city || '')}"></label>
          <label>Latitude<input name="lat" type="number" step="0.000001" min="-90" max="90" value="${esc(record?.lat ?? 40.757)}" data-stop-lat></label>
          <label>Longitude<input name="lng" type="number" step="0.000001" min="-180" max="180" value="${esc(record?.lng ?? -73.99)}" data-stop-lng></label>
          <label class="checkbox-line"><input type="checkbox" name="active"${record ? (record.active !== false ? ' checked' : '') : ' checked'}> Stop is active</label>
        </div>
        <h4 style="margin:14px 0 0">Coordinate picker</h4>
        <div class="admin-map" id="stop-editor-map" data-lat="${esc(record?.lat ?? 40.757)}" data-lng="${esc(record?.lng ?? -73.99)}"></div>
        <p class="map-hint">Click the map to move the pin. The latitude and longitude fields stay in sync.</p>`, record ? 'Save stop' : 'Add stop');
    }

    if (type === 'route') {
      state.editor.id = record?.id || null;
      state.routeStopIds = record ? [...(record.stopIds || [])] : [];
      state.routePath = record ? (record.path || []).map((point) => [point[0], point[1]]) : [];
      const stops = state.data.stops.filter((stop) => stop.active !== false);
      return formShell('route', record ? `Edit ${record.code}` : 'Create route',
        'Stops are visited in the order below. The polyline is the geometry the public map follows, so draw it along the actual road.', `
        <div class="bus-form-grid">
          <label class="span-2">Route name<input name="name" required maxlength="90" value="${esc(record?.name || '')}" placeholder="New York — Boston Express"></label>
          <label>Route number<input name="code" maxlength="16" value="${esc(record?.code || '')}" placeholder="RT-101"></label>
          <label>Time zone<select name="timezone">
            ${TIMEZONE_CHOICES.map((zone) => `<option value="${esc(zone)}"${record?.timezone === zone ? ' selected' : ''}>${esc(zone)}</option>`).join('')}
          </select></label>
          <label>Transport company<select name="companyId" required>${options(state.data.companies, record?.companyId, (company) => company.name)}</select></label>
          <label>Estimated duration (min)<input name="durationMin" type="number" min="10" max="2880" value="${esc(record?.durationMin || 120)}"></label>
          <label>Route distance (km)<input name="distanceKm" type="number" min="1" max="5000" value="${esc(record?.distanceKm || '')}"></label>
          <label>Operating from<input name="operatingStart" type="time" value="${esc(record?.operatingStart || '06:00')}"></label>
          <label>Operating to<input name="operatingEnd" type="time" value="${esc(record?.operatingEnd || '22:00')}"></label>
          <label class="checkbox-line"><input type="checkbox" name="active"${record ? (record.active !== false ? ' checked' : '') : ' checked'}> Route is active</label>
          <fieldset class="span-3" style="border:0;padding:0;margin:0">
            <h4 style="margin:0 0 6px">Operating days</h4>
            <div style="display:flex;flex-wrap:wrap;gap:10px">
              ${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((day) => `<label class="checkbox-line" style="margin:0"><input type="checkbox" name="days" value="${day}"${(record?.operatingDays || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']).includes(day) ? ' checked' : ''}> ${day}</label>`).join('')}
            </div>
          </fieldset>
          <label class="span-3">Route notes<input name="notes" maxlength="200" value="${esc(record?.notes || '')}"></label>
        </div>
        <div class="bus-route-builder">
          <div>
            <h4>Stops in travel order</h4>
            <div class="stop-picker-row">
              <select data-route-stop-select>${stops.map((stop) => `<option value="${esc(stop.id)}">${esc(stop.name)}</option>`).join('')}</select>
              <button type="button" class="mini-button" data-route-add-stop>Add stop</button>
            </div>
            <ol class="route-order-list" data-route-order></ol>
            <p class="map-hint">The first stop is the departure terminal; the last is the destination.</p>
          </div>
          <div>
            <h4>Route geometry</h4>
            <textarea data-route-path placeholder="40.757,-73.990&#10;41.0,-73.5" style="min-height:96px"></textarea>
            <div class="admin-map" id="route-editor-map" data-path=""></div>
            <p class="map-hint">Click the map to append points. One “lat,lng” pair per line.</p>
          </div>
        </div>`, record ? 'Save route' : 'Create route');
    }

    // Journey
    const journey = record;
    state.editor.id = journey?.id || null;
    const defaultCompanyId = journey?.companyId || state.data.companies[0]?.id;
    const buses = state.data.buses.filter((bus) => bus.companyId === defaultCompanyId);
    const journeyZone = routeOf(journey?.routeId || state.data.routes[0]?.id)?.timezone || 'Europe/London';
    const departure = journey ? localParts(journey.departureAt, journeyZone) : { date: '', time: '' };
    const arrival = journey ? localParts(journey.arrivalAt, journeyZone) : { date: '', time: '' };
    state.journeyStopTimes = journey
      ? (journey.stopTimes || []).map((entry) => {
        const arr = localParts(entry.arrivalAt, journeyZone);
        const dep = localParts(entry.departureAt, journeyZone);
        return { stopId: entry.stopId, arrivalDate: arr.date, arrivalTime: arr.time, departureDate: dep.date, departureTime: dep.time };
      })
      : null;
    return formShell('journey', journey ? `Edit ${journey.code}` : 'Publish a journey',
      'Times are entered and displayed in the route local time zone. The bus is held at the departure terminal until the scheduled time.', `
      <div class="bus-form-grid">
        <label>Transport company<select name="companyId" data-journey-company>${options(state.data.companies, defaultCompanyId, (company) => company.name)}</select></label>
        <label>Bus<select name="busId" data-journey-bus>${options(buses, journey?.busId, (bus) => `${bus.code} · ${bus.registration}`)}</select></label>
        <label>Route<select name="routeId" data-journey-route>${options(state.data.routes, journey?.routeId, (route) => `${route.code} · ${route.name}`)}</select></label>
        <label>Departure location<input name="origin" maxlength="90" value="${esc(journey?.origin || '')}" data-journey-origin placeholder="New York · Port Authority Terminal"></label>
        <label>Destination<input name="destination" maxlength="90" value="${esc(journey?.destination || '')}" data-journey-destination placeholder="Boston · South Station"></label>
        <label>Journey state<select name="status">
          <option value="scheduled"${!journey || journey.status === 'scheduled' ? ' selected' : ''}>Scheduled</option>
          <option value="delayed"${journey?.status === 'delayed' ? ' selected' : ''}>Delayed</option>
          <option value="cancelled"${journey?.status === 'cancelled' ? ' selected' : ''}>Cancelled</option>
          <option value="completed"${journey?.status === 'completed' ? ' selected' : ''}>Completed · arrival confirmed</option>
        </select></label>
        <label>Departure date<input name="departureDate" type="date" required value="${esc(departure.date)}" data-journey-dep-date></label>
        <label>Departure time<input name="departureTime" type="time" required value="${esc(departure.time)}" data-journey-dep-time></label>
        <label>Expected arrival date<input name="arrivalDate" type="date" required value="${esc(arrival.date)}" data-journey-arr-date></label>
        <label>Expected arrival time<input name="arrivalTime" type="time" required value="${esc(arrival.time)}" data-journey-arr-time></label>
        <label class="span-2">Journey notes<input name="notes" maxlength="200" value="${esc(journey?.notes || '')}"></label>
        <label class="checkbox-line"><input type="checkbox" name="publicVisible"${!journey || journey.publicVisible !== false ? ' checked' : ''}> Visible on public tracker</label>
        ${journey?.status === 'delayed' ? `<label>Delay minutes<input name="delayMinutes" type="number" min="0" max="1440" value="${esc(journey.delayMinutes || 0)}"></label><label class="span-2">Delay reason<input name="delayReason" maxlength="160" value="${esc(journey.delayReason || '')}"></label>` : ''}
        ${journey?.status === 'cancelled' ? `<label class="span-2">Cancellation reason<input name="cancelReason" maxlength="160" value="${esc(journey.cancelReason || '')}"></label>` : ''}
      </div>
      <div class="span-3" style="margin-top:14px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px">
          <h4 style="margin:0">Estimated stop schedule</h4>
          <button type="button" class="mini-button" data-journey-generate>Recalculate from route</button>
        </div>
        <div data-journey-stop-times></div>
        <p class="map-hint">Times are derived from the stop's position on the route geometry and can be adjusted before saving.</p>
      </div>`, journey ? 'Save journey' : 'Publish journey');
  }

  function actionHtml() {
    const action = state.action;
    if (!action) return '';
    const journey = state.data.journeys.find((entry) => entry.id === action.id);
    if (!journey) return '';
    if (action.type === 'delay') {
      return `<form class="bus-action-panel" data-form="delay" data-id="${esc(journey.id)}">
        <h4>Record a delay · ${esc(journey.code)}</h4>
        <p class="bus-form-note">The expected arrival and all upcoming stop times move by this amount. The public tracker recalculates immediately.</p>
        <div class="bus-form-grid">
          <label>Delay (minutes)<input name="delayMinutes" type="number" min="1" max="1440" value="30" required></label>
          <label class="span-2">Reason<input name="reason" maxlength="160" required placeholder="Traffic build-up at Berger interchange"></label>
        </div>
        <div class="bus-form-actions">
          <p class="form-status" data-form-status></p>
          <button type="button" class="btn btn-ghost btn-small" data-action-cancel>Cancel</button>
          <button type="submit" class="btn btn-primary btn-small">Apply delay</button>
        </div>
      </form>`;
    }
    return `<form class="bus-action-panel" data-form="cancel" data-id="${esc(journey.id)}">
      <h4>Cancel journey · ${esc(journey.code)}</h4>
      <p class="bus-form-note">Cancelling removes estimated movement from the public tracker and shows the reason to visitors.</p>
      <div class="bus-form-grid">
        <label class="span-3">Reason<input name="reason" maxlength="160" required placeholder="Vehicle withdrawn for maintenance"></label>
      </div>
      <div class="bus-form-actions">
        <p class="form-status" data-form-status></p>
        <button type="button" class="btn btn-ghost btn-small" data-action-cancel>Keep journey</button>
        <button type="submit" class="btn btn-primary btn-small">Cancel journey</button>
      </div>
    </form>`;
  }

  /* ---------------------------- map aids --------------------------- */

  function mapSetup(element, { onClick, zoom = 7 } = {}) {
    if (!element || !window.L) return null;
    const map = L.map(element, { scrollWheelZoom: false, zoomControl: true }).setView([9.0, 7.6], zoom);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>'
    }).addTo(map);
    if (onClick) map.on('click', (event) => onClick(event.latlng.lat, event.latlng.lng));
    window.setTimeout(() => map.invalidateSize(), 80);
    return map;
  }

  function bindStopMap() {
    const form = desk.querySelector('[data-form="stop"]');
    if (!form) return;
    const container = form.querySelector('#stop-editor-map');
    if (!container) return;
    const latInput = form.querySelector('[data-stop-lat]');
    const lngInput = form.querySelector('[data-stop-lng]');
    const start = [Number(container.dataset.lat) || 40.757, Number(container.dataset.lng) || -73.99];
    const map = mapSetup(container, {
      zoom: 10,
      onClick: (lat, lng) => {
        latInput.value = lat.toFixed(6);
        lngInput.value = lng.toFixed(6);
        marker.setLatLng([lat, lng]);
      }
    });
    if (!map) return;
    map.setView(start, 10);
    const marker = L.marker(start, { draggable: true }).addTo(map);
    marker.on('dragend', () => {
      const point = marker.getLatLng();
      latInput.value = point.lat.toFixed(6);
      lngInput.value = point.lng.toFixed(6);
    });
    const sync = () => {
      const lat = Number(latInput.value);
      const lng = Number(lngInput.value);
      if (Number.isFinite(lat) && Number.isFinite(lng)) marker.setLatLng([lat, lng]);
    };
    latInput.addEventListener('change', sync);
    lngInput.addEventListener('change', sync);
  }

  function drawRouteMap(map, path) {
    if (!map) return;
    if (state.routeLayer) map.removeLayer(state.routeLayer);
    if (!path.length) {
      state.routeLayer = null;
      return;
    }
    const layers = [];
    if (path.length >= 2) {
      layers.push(L.polyline(path, { color: '#0e5a4e', weight: 4, opacity: 0.9 }).addTo(map));
    }
    path.forEach((point, index) => {
      layers.push(L.circleMarker(point, {
        radius: index === 0 || index === path.length - 1 ? 6 : 4,
        color: index === 0 ? '#16211f' : '#d9481f',
        fillColor: '#fbf7ef', fillOpacity: 1, weight: 2
      }).addTo(map));
    });
    state.routeLayer = L.layerGroup(layers).addTo(map);
    if (path.length) map.fitBounds(L.latLngBounds(path).pad(0.15), { animate: false, maxZoom: 13 });
  }

  function bindRouteBuilder() {
    const form = desk.querySelector('[data-form="route"]');
    if (!form) return;
    const orderList = form.querySelector('[data-route-order]');
    const pathText = form.querySelector('[data-route-path]');
    const container = form.querySelector('#route-editor-map');

    const renderOrder = () => {
      if (!orderList) return;
      orderList.innerHTML = state.routeStopIds.map((stopId, index) => {
        const stop = stopOf(stopId);
        return `<li>
          <b>${String(index + 1).padStart(2, '0')}</b>
          <span>${esc(stop?.name || 'Unknown stop')}</span>
          <button type="button" class="mini-button" data-stop-move="up" data-index="${index}" ${index === 0 ? 'disabled' : ''} aria-label="Move up">↑</button>
          <button type="button" class="mini-button" data-stop-move="down" data-index="${index}" ${index === state.routeStopIds.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button>
          <button type="button" class="mini-button danger" data-stop-remove="${index}" aria-label="Remove">×</button>
        </li>`;
      }).join('') || '<li><span>No stops added yet.</span></li>';
    };

    const renderPath = () => {
      if (pathText) pathText.value = state.routePath.map((point) => `${point[0]},${point[1]}`).join('\n');
      drawRouteMap(state.routeMap, state.routePath);
    };

    // Re-derive the drawn path from the current stop order so the map
    // follows reorders and removals in the Stops in Travel Order list.
    const syncRoutePathFromStops = () => {
      const ordered = state.routeStopIds.map((id) => stopOf(id)).filter(Boolean);
      if (ordered.length < 2) return;
      const path = [];
      for (const stop of ordered) {
        const point = [Number(stop.lat), Number(stop.lng)];
        const last = path[path.length - 1];
        if (!last || last[0] !== point[0] || last[1] !== point[1]) path.push(point);
      }
      if (path.length < 2) return;
      state.routePath = path;
      if (pathText) pathText.value = state.routePath.map((point) => `${point[0]},${point[1]}`).join('\n');
      drawRouteMap(state.routeMap, state.routePath);
    };

    renderOrder();
    if (pathText) pathText.value = state.routePath.map((point) => `${point[0]},${point[1]}`).join('\n');

    state.routeMap = mapSetup(container, {
      zoom: 7,
      onClick: (lat, lng) => {
        state.routePath.push([Math.round(lat * 1e6) / 1e6, Math.round(lng * 1e6) / 1e6]);
        renderPath();
      }
    });
    if (state.routeMap) {
      drawRouteMap(state.routeMap, state.routePath);
      window.setTimeout(() => state.routeMap.invalidateSize(), 120);
    }

    form.querySelector('[data-route-add-stop]')?.addEventListener('click', () => {
      const select = form.querySelector('[data-route-stop-select]');
      const value = select?.value;
      if (!value) return;
      if (!state.routeStopIds.includes(value)) {
        state.routeStopIds.push(value);
        syncRoutePathFromStops();
      }
      renderOrder();
    });

    orderList?.addEventListener('click', (event) => {
      const move = event.target.closest('[data-stop-move]');
      if (move) {
        const index = Number(move.dataset.index);
        const target = move.dataset.stopMove === 'up' ? index - 1 : index + 1;
        if (target < 0 || target >= state.routeStopIds.length) return;
        const [entry] = state.routeStopIds.splice(index, 1);
        state.routeStopIds.splice(target, 0, entry);
        renderOrder();
        syncRoutePathFromStops();
        return;
      }
      const remove = event.target.closest('[data-stop-remove]');
      if (remove) {
        state.routeStopIds.splice(Number(remove.dataset.stopRemove), 1);
        renderOrder();
        syncRoutePathFromStops();
      }
    });

    pathText?.addEventListener('change', () => {
      state.routePath = pathText.value.split(/\n+/).map((line) => line.split(/[,;\s]+/).map(Number))
        .filter((point) => point.length >= 2 && Number.isFinite(point[0]) && Number.isFinite(point[1]))
        .map((point) => [point[0], point[1]]);
      drawRouteMap(state.routeMap, state.routePath);
    });
  }

  /* ------------------------ journey stop times --------------------- */

  const toRad = (degrees) => (degrees * Math.PI) / 180;

  function kmBetween(from, to) {
    const dLat = toRad(to[0] - from[0]);
    const dLng = toRad(to[1] - from[1]);
    const a = Math.sin(dLat / 2) ** 2
      + Math.cos(toRad(from[0])) * Math.cos(toRad(to[0])) * Math.sin(dLng / 2) ** 2;
    return 6371.0088 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function geometryForPath(path) {
    const points = (path || []).filter((point) => Array.isArray(point) && point.length >= 2);
    if (points.length < 2) return null;
    const cumulative = [0];
    let total = 0;
    for (let index = 1; index < points.length; index += 1) {
      total += kmBetween(points[index - 1], points[index]);
      cumulative.push(total);
    }
    return total > 0.05 ? { points, cumulative, total } : null;
  }

  function fractionOnPath(geometry, stop) {
    if (!geometry || !stop) return null;
    const scale = Math.cos(toRad(stop.lat));
    let best = 0;
    let bestDistance = Infinity;
    for (let index = 1; index < geometry.points.length; index += 1) {
      const start = geometry.points[index - 1];
      const end = geometry.points[index];
      const ax = start[1] * scale; const ay = start[0];
      const bx = end[1] * scale; const by = end[0];
      const px = stop.lng * scale; const py = stop.lat;
      const dx = bx - ax; const dy = by - ay;
      const lengthSquared = dx * dx + dy * dy;
      let ratio = lengthSquared > 0 ? ((px - ax) * dx + (py - ay) * dy) / lengthSquared : 0;
      ratio = Math.min(1, Math.max(0, ratio));
      const distance = Math.hypot(ax + dx * ratio - px, ay + dy * ratio - py);
      if (distance < bestDistance) {
        bestDistance = distance;
        const span = geometry.cumulative[index] - geometry.cumulative[index - 1];
        best = (geometry.cumulative[index - 1] + span * ratio) / geometry.total;
      }
    }
    return best;
  }

  function zonedIso(date, time, timeZone) {
    if (!date || !time) return null;
    const stamp = new Date(`${date}T${time}:00Z`);
    if (Number.isNaN(stamp.getTime())) return null;
    return new Date(stamp.getTime() + zoneOffsetMs(timeZone, stamp)).toISOString();
  }

  function computeStopTimesFor(routeId, depDate, depTime, arrDate, arrTime) {
    const route = routeOf(routeId);
    if (!route) return [];
    const geometry = geometryForPath(route.path);
    const zone = route.timezone || 'Europe/London';
    const departure = Date.parse(zonedIso(depDate, depTime, zone));
    const arrival = Date.parse(zonedIso(arrDate, arrTime, zone));
    if (!geometry || !Number.isFinite(departure) || !Number.isFinite(arrival) || arrival <= departure) return [];
    const stops = (route.stopIds || []).map(stopOf).filter(Boolean);
    return stops.map((stop, index) => {
      const last = index === stops.length - 1;
      const fraction = last ? 1 : (fractionOnPath(geometry, stop) ?? index / Math.max(1, stops.length - 1));
      const arrive = departure + (arrival - departure) * fraction;
      const depart = last ? arrive : Math.min(arrival, arrive + 3 * 60000);
      const arrParts = localParts(new Date(arrive).toISOString(), zone);
      const depParts = localParts(new Date(depart).toISOString(), zone);
      return {
        stopId: stop.id,
        arrivalDate: arrParts.date,
        arrivalTime: arrParts.time,
        departureDate: depParts.date,
        departureTime: depParts.time
      };
    });
  }

  function renderJourneyStopTimes() {
    const host = desk.querySelector('[data-journey-stop-times]');
    if (!host) return;
    const rows = state.journeyStopTimes || [];
    if (!rows.length) {
      host.innerHTML = '<p class="map-hint" style="margin-top:8px">Choose a route and enter the departure and arrival times, then recalculate the stop schedule.</p>';
      return;
    }
    host.innerHTML = `<table class="stop-time-table">
      <thead><tr><th>Stop</th><th>Arrival date</th><th>Arrival time</th><th>Departure date</th><th>Departure time</th></tr></thead>
      <tbody>${rows.map((row) => {
        const stop = stopOf(row.stopId);
        return `<tr data-stop-row="${esc(row.stopId)}">
          <td>${esc(stop?.name || 'Unknown stop')}</td>
          <td><input type="date" data-field="arrivalDate" value="${esc(row.arrivalDate)}"></td>
          <td><input type="time" data-field="arrivalTime" value="${esc(row.arrivalTime)}"></td>
          <td><input type="date" data-field="departureDate" value="${esc(row.departureDate)}"></td>
          <td><input type="time" data-field="departureTime" value="${esc(row.departureTime)}"></td>
        </tr>`;
      }).join('')}</tbody>
    </table>`;
  }

  function regenerateJourneyStopTimes() {
    const form = desk.querySelector('[data-form="journey"]');
    if (!form) return;
    const data = new FormData(form);
    state.journeyStopTimes = computeStopTimesFor(
      String(data.get('routeId') || ''),
      String(data.get('departureDate') || ''),
      String(data.get('departureTime') || ''),
      String(data.get('arrivalDate') || ''),
      String(data.get('arrivalTime') || '')
    );
    renderJourneyStopTimes();
  }

  function bindJourneyTimes() {
    const form = desk.querySelector('[data-form="journey"]');
    if (!form) return;
    renderJourneyStopTimes();

    const companySelect = form.querySelector('[data-journey-company]');
    const busSelect = form.querySelector('[data-journey-bus]');
    companySelect?.addEventListener('change', () => {
      const companyId = companySelect.value;
      const buses = state.data.buses.filter((bus) => bus.companyId === companyId);
      if (busSelect) {
        busSelect.innerHTML = options(buses, buses[0]?.id, (bus) => `${bus.code} · ${bus.registration}`);
      }
    });

    const routeSelect = form.querySelector('[data-journey-route]');
    const applyRouteDefaults = () => {
      const route = routeOf(routeSelect?.value);
      if (!route) return;
      const stops = (route.stopIds || []).map(stopOf).filter(Boolean);
      const origin = form.querySelector('[data-journey-origin]');
      const destination = form.querySelector('[data-journey-destination]');
      if (origin && !origin.value) origin.value = stops[0]?.name || '';
      if (destination && !destination.value) destination.value = stops[stops.length - 1]?.name || '';
      if (companySelect && route.companyId && companySelect.value !== route.companyId) {
        companySelect.value = route.companyId;
        companySelect.dispatchEvent(new Event('change'));
      }
      regenerateJourneyStopTimes();
    };
    routeSelect?.addEventListener('change', applyRouteDefaults);

    form.querySelectorAll('[data-journey-dep-date], [data-journey-dep-time], [data-journey-arr-date], [data-journey-arr-time]')
      .forEach((input) => input.addEventListener('change', regenerateJourneyStopTimes));
    form.querySelector('[data-journey-generate]')?.addEventListener('click', regenerateJourneyStopTimes);

    form.querySelector('[data-journey-stop-times]')?.addEventListener('change', (event) => {
      const input = event.target.closest('input[data-field]');
      if (!input) return;
      const row = input.closest('[data-stop-row]');
      const entry = state.journeyStopTimes?.find((item) => item.stopId === row?.dataset.stopRow);
      if (entry) entry[input.dataset.field] = input.value;
    });

    if (!state.journeyStopTimes?.length) regenerateJourneyStopTimes();
  }

  /* ------------------------------------------------------------------ */
  /* Actions                                                             */
  /* ------------------------------------------------------------------ */

  const TYPE_FOR_TAB = { journeys: 'journey', companies: 'company', buses: 'bus', routes: 'route', stops: 'stop' };
  const COLLECTION = { company: 'companies', bus: 'buses', route: 'routes', stop: 'stops', journey: 'journeys' };

  function openEditor(type, id = null) {
    state.editor = { type, id };
    state.action = null;
    state.images = { company: '', bus: '' };
    renderPanel();
    window.requestAnimationFrame(() => {
      desk.querySelector('.bus-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      desk.querySelector('.bus-form input, .bus-form select')?.focus({ preventScroll: true });
    });
  }

  function closeEditor() {
    state.editor = null;
    state.action = null;
    renderPanel();
  }

  function formPayload(form) {
    const data = Object.fromEntries(new FormData(form));
    const type = form.dataset.form;
    if (type === 'company') {
      if (data.phone) {
        const phoneApi = window.AiroPackPhone;
        if (phoneApi) {
          const result = phoneApi.normalizePhone(data.phone, data.phoneCountry);
          if (!result.valid) throw new Error(result.error);
          data.phone = result.formatted;
        }
      }
      delete data.phoneCountry;
      return { ...data, logo: state.images.company, active: form.elements.active?.checked === true };
    }
    if (type === 'bus') {
      return {
        ...data,
        image: state.images.bus,
        capacity: Number(data.capacity),
        active: form.elements.active?.checked === true
      };
    }
    if (type === 'stop') {
      return { ...data, lat: Number(data.lat), lng: Number(data.lng), active: form.elements.active?.checked === true };
    }
    if (type === 'route') {
      return {
        ...data,
        stopIds: [...state.routeStopIds],
        path: [...state.routePath],
        durationMin: Number(data.durationMin),
        distanceKm: Number(data.distanceKm),
        operatingDays: new FormData(form).getAll('days'),
        active: form.elements.active?.checked === true
      };
    }
    if (type === 'journey') {
      const stopSchedule = [];
      form.querySelectorAll('[data-stop-row]').forEach((row) => {
        const field = (name) => row.querySelector(`[data-field="${name}"]`)?.value || '';
        stopSchedule.push({
          stopId: row.dataset.stopRow,
          arrivalDate: field('arrivalDate'),
          arrivalTime: field('arrivalTime'),
          departureDate: field('departureDate'),
          departureTime: field('departureTime')
        });
      });
      return {
        ...data,
        stopSchedule,
        publicVisible: form.elements.publicVisible?.checked === true,
        delayMinutes: data.delayMinutes ? Number(data.delayMinutes) : undefined
      };
    }
    return data;
  }

  desk.addEventListener('submit', async (event) => {
    const form = event.target.closest('form[data-form]');
    if (!form) return;
    event.preventDefault();
    const type = form.dataset.form;
    const status = form.querySelector('[data-form-status]');
    const submit = form.querySelector('[type="submit"]');
    const original = submit?.textContent;
    if (submit) {
      submit.disabled = true;
      submit.textContent = 'Saving…';
    }
    if (status) {
      status.textContent = '';
      delete status.dataset.state;
    }
    try {
      if (type === 'delay') {
        const data = Object.fromEntries(new FormData(form));
        await api(`/api/admin/bus/journeys/${encodeURIComponent(form.dataset.id)}/delay`, {
          method: 'POST',
          body: JSON.stringify({ delayMinutes: Number(data.delayMinutes), reason: data.reason })
        });
        state.action = null;
        await refresh('Delay published. The public tracker now uses the revised arrival time.');
        return;
      }
      if (type === 'cancel') {
        const data = Object.fromEntries(new FormData(form));
        await api(`/api/admin/bus/journeys/${encodeURIComponent(form.dataset.id)}/status`, {
          method: 'POST',
          body: JSON.stringify({ status: 'cancelled', reason: data.reason })
        });
        state.action = null;
        await refresh('Journey cancelled. It is still listed publicly with the cancellation notice.');
        return;
      }

      const payload = formPayload(form);
      const id = state.editor?.id;
      const collection = COLLECTION[type];
      await api(`/api/admin/bus/${collection}${id ? `/${encodeURIComponent(id)}` : ''}`, {
        method: id ? 'PATCH' : 'POST',
        body: JSON.stringify(payload)
      });
      state.editor = null;
      state.action = null;
      const labels = { company: 'Transport company saved.', bus: 'Bus saved.', stop: 'Bus stop saved.', route: 'Route saved.', journey: 'Journey saved. The public tracker uses it immediately.' };
      await refresh(labels[type] || 'Saved.');
    } catch (error) {
      if (status) {
        status.textContent = error.message;
        status.dataset.state = 'error';
      } else {
        setStatus(error.message, 'error');
      }
      if (error.status === 401) setStatus('Sign in to manage the bus network.', 'error');
    } finally {
      if (submit) {
        submit.disabled = false;
        submit.textContent = original;
      }
    }
  });

  desk.addEventListener('click', async (event) => {
    const create = event.target.closest('[data-new]');
    if (create) {
      openEditor(TYPE_FOR_TAB[create.dataset.new] || 'journey');
      return;
    }

    const edit = event.target.closest('[data-edit]');
    if (edit) {
      openEditor(edit.dataset.edit, edit.dataset.id);
      return;
    }

    if (event.target.closest('[data-form-cancel]') || event.target.closest('[data-action-cancel]')) {
      closeEditor();
      return;
    }

    const journeyAction = event.target.closest('[data-action-journey]');
    if (journeyAction) {
      const id = journeyAction.dataset.id;
      const action = journeyAction.dataset.actionJourney;
      if (action === 'delay') {
        state.editor = null;
        state.action = { type: 'delay', id };
        renderPanel();
        desk.querySelector('.bus-action-panel')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
      if (action === 'cancel') {
        state.editor = null;
        state.action = { type: 'cancel', id };
        renderPanel();
        desk.querySelector('.bus-action-panel')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
      if (action === 'complete') {
        const journey = state.data.journeys.find((entry) => entry.id === id);
        if (!journey) return;
        if (!window.confirm(`Confirm that ${journey.code} has arrived at ${journey.destination}? This marks the arrival as confirmed.`)) return;
        try {
          await api(`/api/admin/bus/journeys/${encodeURIComponent(id)}/status`, {
            method: 'POST',
            body: JSON.stringify({ status: 'completed' })
          });
          await refresh(`Arrival confirmed for ${journey.code}.`);
        } catch (error) {
          setStatus(error.message, 'error');
        }
        return;
      }
      if (action === 'visibility') {
        const visible = journeyAction.dataset.visible === 'true';
        try {
          await api(`/api/admin/bus/journeys/${encodeURIComponent(id)}/visibility`, {
            method: 'POST',
            body: JSON.stringify({ visible })
          });
          await refresh(visible ? 'Journey published to the public tracker.' : 'Journey hidden from the public tracker.');
        } catch (error) {
          setStatus(error.message, 'error');
        }
        return;
      }
    }

    const remove = event.target.closest('[data-delete]');
    if (remove) {
      const type = remove.dataset.delete;
      const id = remove.dataset.id;
      const labels = { company: 'transport company', bus: 'bus', stop: 'bus stop', route: 'route', journey: 'journey' };
      if (!window.confirm(`Delete this ${labels[type]}? This cannot be undone.`)) return;
      try {
        await api(`/api/admin/bus/${COLLECTION[type]}/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (state.editor?.id === id) state.editor = null;
        await refresh(`${labels[type][0].toUpperCase()}${labels[type].slice(1)} deleted.`);
      } catch (error) {
        setStatus(error.message, 'error');
      }
    }
  });

  window.loadBusDesk = () => refresh();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      if (!document.getElementById('auth-view') || document.getElementById('console-view')?.hidden === false) refresh();
    }, { once: true });
  } else if (document.getElementById('console-view')?.hidden === false) {
    refresh();
  }
})();
