'use strict';

(function () {
  const params = new URLSearchParams(location.search);
  const ref = params.get('ref');
  const token = params.get('token');
  const root = document.getElementById('verify-root');

  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[character]));

  function money(value, currency) {
    const amount = Number(value) || 0;
    try {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: currency || 'USD',
        maximumFractionDigits: 2
      }).format(amount);
    } catch {
      return `${(currency || 'USD')} ${amount.toFixed(2)}`;
    }
  }

  function moment(value, timeZone) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    try {
      return new Intl.DateTimeFormat('en-GB', {
        weekday: 'short', day: '2-digit', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: false,
        timeZone: timeZone || 'UTC'
      }).format(date);
    } catch {
      return '—';
    }
  }

  const REASONS = {
    invalid: {
      title: 'No valid boarding pass.',
      body: 'This link is not a real AiroPack boarding pass, or the pass token does not match the booking. Ask the passenger for the printed pass.'
    },
    cancelled: {
      title: 'This ticket is cancelled.',
      body: 'The booking was cancelled or refunded. Do not board the passenger. Send them to the operator desk.'
    },
    unpaid: {
      title: 'Payment is not complete.',
      body: 'The operator has not confirmed full payment for this booking. Do not board the passenger until the desk records the payment.'
    }
  };

  function messageMarkup(reason, reference) {
    const info = REASONS[reason] || REASONS.invalid;
    return `<section class="bus-scan-result bus-scan-result--invalid">
      <div class="result-top">
        <span class="status-pill status-pill--invalid"><span class="pulse" aria-hidden="true"></span>Not valid</span>
        <p class="mono">Boarding ledger · staff scan</p>
      </div>
      <h1>${esc(info.title)}</h1>
      <p class="bus-scan-reason">${esc(info.body)}</p>
      ${reference ? `<p class="mono">Reference ${esc(reference)}</p>` : ''}
      <p class="result-privacy">If the passenger says this is a mistake, check the booking in the admin bus desk before you board.</p>
    </section>`;
  }

  function statusPill(booking, journeyStatus) {
    if (booking.boardingStatus === 'boarded') {
      return '<span class="status-pill"><span class="pulse" aria-hidden="true"></span>Boarded</span>';
    }
    if (journeyStatus === 'completed') {
      return '<span class="status-pill status-pill--pending"><span class="pulse" aria-hidden="true"></span>Valid · journey ended</span>';
    }
    return '<span class="status-pill"><span class="pulse" aria-hidden="true"></span>Paid · valid</span>';
  }

  function resultMarkup(payload) {
    const journey = payload.journey || {};
    const operator = payload.operator || {};
    const bus = payload.bus || {};
    const timeZone = journey.timezone || 'UTC';
    const boarded = payload.boardingStatus === 'boarded';
    const balance = Math.max(0, Number(payload.ticketPrice || 0) - Number(payload.amountPaid || 0));

    document.title = `${payload.reference} — boarding pass check`;

    return `<article class="dossier bus-scan-result">
      <header class="dossier-masthead">
        <div>
          <p class="print-brand">airopack</p>
          <div class="bus-operator-brand">
            <span class="bus-operator-logo">${operator.logo ? `<img src="${esc(operator.logo)}" alt="">` : esc((operator.name || 'BO').slice(0, 2).toUpperCase())}</span>
            <span class="mono">${esc(operator.name || 'Bus operator')}</span>
          </div>
          <p class="eyebrow"><span>SC</span> Staff scan · boarding pass check</p>
          <h1 class="dossier-title">${esc(payload.reference)}</h1>
          <p class="dossier-sub">${esc(operator.name || 'Bus operator')} · ${esc(journey.code || '')} · ${esc(journey.origin || '')} → ${esc(journey.destination || '')}</p>
        </div>
        <div class="bus-pass-status">
          ${statusPill(payload, journey.status)}
          <div class="dossier-actions">
            <a class="btn btn-primary btn-small" href="/bus-status.html?ref=${encodeURIComponent(payload.reference)}">Public status</a>
          </div>
        </div>
      </header>

      <dl class="meta-strip">
        <div><dt>Passenger</dt><dd>${esc(payload.passengerName || '—')}</dd></div>
        <div><dt>Seat</dt><dd>${esc(payload.seat || '—')}</dd></div>
        <div><dt>Boarding</dt><dd>${esc(boarded ? 'Boarded' : 'Not yet boarded')}</dd></div>
        <div><dt>Payment</dt><dd>${esc(String(payload.paymentStatus || '').toUpperCase())}</dd></div>
        <div><dt>Bus</dt><dd>${esc(bus.registration || bus.code || '—')}</dd></div>
        <div><dt>Operator</dt><dd>${esc(operator.name || '—')}</dd></div>
      </dl>

      <section class="block">
        <p class="block-label"><b>01</b>Journey<br>Route and time</p>
        <div>
          <h2>${esc(journey.origin || 'Departure')} to ${esc(journey.destination || 'Destination')}</h2>
          <p class="block-intro">${esc(journey.code || 'Bus service')} · ${esc(journey.status || 'Scheduled')} · times in ${esc(timeZone)}</p>
          <div class="route bus-route-card">
            <div class="route-top">
              <span>${esc(payload.boardingTerminal || journey.origin || 'Departure terminal')}</span>
              <span>${esc(bus.type || 'Coach service')}</span>
            </div>
            <div class="route-main">
              <div class="endpoint">
                <div class="endpoint-code">Departure</div>
                <div class="endpoint-city">${esc(journey.origin || '—')}</div>
                <div class="endpoint-airport">Leaves</div>
                <div class="endpoint-meta"><span>${esc(moment(journey.departureAt, timeZone))}</span></div>
              </div>
              <div class="route-mid" aria-hidden="true">
                <svg viewBox="0 0 104 26" fill="none"><path d="M3 21C26 4 76 4 101 17" stroke="currentColor" stroke-width="1.7" stroke-dasharray="5 4"/><circle cx="3" cy="21" r="3" fill="currentColor"/><circle cx="101" cy="17" r="3" fill="currentColor"/><path d="M46 15h13v6H46z" fill="currentColor"/><circle cx="49" cy="23" r="2" fill="currentColor"/><circle cx="56" cy="23" r="2" fill="currentColor"/></svg>
              </div>
              <div class="endpoint endpoint--arrival">
                <div class="endpoint-code">Arrival</div>
                <div class="endpoint-city">${esc(journey.destination || '—')}</div>
                <div class="endpoint-airport">Reaches</div>
                <div class="endpoint-meta"><span>${esc(moment(journey.arrivalAt, timeZone))}</span></div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="block">
        <p class="block-label"><b>02</b>Check<br>What staff see</p>
        <div>
          <div class="passenger">
            <div class="passenger-head">
              <p class="passenger-name">${esc(payload.passengerName || 'Passenger')}</p>
              <span class="passenger-role">Seat ${esc(payload.seat || '—')}</span>
            </div>
            <dl class="passenger-grid">
              <div><dt>Boarding terminal</dt><dd>${esc(payload.boardingTerminal || journey.origin || '—')}</dd></div>
              <div><dt>Journey status</dt><dd>${esc(journey.status || '—')}</dd></div>
              <div><dt>Payment status</dt><dd>${esc(String(payload.paymentStatus || '').toUpperCase())}</dd></div>
              <div><dt>Boarding status</dt><dd>${esc(boarded ? 'Boarded' : 'Not yet boarded')}</dd></div>
            </dl>
          </div>
          <div class="fare">
            <div class="fare-row"><span>Ticket price</span><span>${esc(money(payload.ticketPrice, payload.currency))}</span></div>
            <div class="fare-row"><span>Amount received</span><span>${esc(money(payload.amountPaid, payload.currency))}</span></div>
            <div class="fare-row"><span>Outstanding balance</span><span>${esc(money(balance, payload.currency))}</span></div>
          </div>
          <div class="fare-total">
            <span>Paid in full</span>
            <span>${esc(payload.paymentStatus === 'paid' ? money(payload.amountPaid, payload.currency) : 'Not paid')}</span>
          </div>
          <p class="fare-notes">Checked ${esc(moment(payload.checkedAt, timeZone))}. The token on the pass is valid only for this booking.</p>
        </div>
      </section>

      <footer class="dossier-foot">
        <p class="mono">${esc(payload.reference)} · AiroPack bus boarding ledger · ${esc(operator.name || 'Bus operator')}</p>
        <p class="mono">Staff scan page</p>
      </footer>
    </article>`;
  }

  async function load() {
    if (!ref || !token) {
      root.innerHTML = messageMarkup('invalid', ref || '');
      return;
    }
    try {
      const response = await fetch(`/api/bus/bookings/${encodeURIComponent(ref)}/verify?token=${encodeURIComponent(token)}`, {
        headers: { Accept: 'application/json' }
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        root.innerHTML = messageMarkup('invalid', ref);
        return;
      }
      if (!payload.valid) {
        root.innerHTML = messageMarkup(payload.reason, payload.reference || ref);
        return;
      }
      root.innerHTML = resultMarkup(payload);
    } catch {
      root.innerHTML = messageMarkup('invalid', ref);
    }
  }

  load();
})();
