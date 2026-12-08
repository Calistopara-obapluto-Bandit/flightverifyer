'use strict';

(function () {
  const params = new URLSearchParams(location.search);
  const ref = params.get('ref');
  const token = params.get('token');
  const root = document.getElementById('pass-root');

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
        weekday: 'short',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone: timeZone || 'UTC'
      }).format(date);
    } catch {
      return new Intl.DateTimeFormat('en-GB', {
        day: '2-digit', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC'
      }).format(date);
    }
  }

  function timeOnly(value, timeZone) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    try {
      return new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit', minute: '2-digit', hour12: false, timeZone: timeZone || 'UTC'
      }).format(date);
    } catch {
      return '—';
    }
  }

  function dateOnly(value, timeZone) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    try {
      return new Intl.DateTimeFormat('en-GB', {
        weekday: 'short', day: '2-digit', month: 'short', year: 'numeric',
        timeZone: timeZone || 'UTC'
      }).format(date);
    } catch {
      return '—';
    }
  }

  function watermarkMarkup() {
    const marks = Array.from({ length: 15 }, () => `
      <div class="print-watermark__mark">
        <span class="print-watermark__rule"></span>
        <span class="print-watermark__word">airopack</span>
        <span class="print-watermark__tag">VERIFICATION LEDGER</span>
      </div>`).join('');
    return `<div class="print-watermark" aria-hidden="true">${marks}</div>`;
  }

  function barcodeMarkup(code) {
    const seed = Array.from(String(code)).map((character) => character.charCodeAt(0));
    const bars = Array.from({ length: 46 }, (_, index) => {
      const weight = seed[index % seed.length] + index * 7;
      return `<span style="width:${1 + (weight % 3)}px;height:${10 + (weight % 14)}px"></span>`;
    }).join('');
    return `<div class="bus-barcode"><div class="bus-barcode__bars" aria-hidden="true">${bars}</div><p class="mono">${esc(code)} · AiroPack boarding ledger</p></div>`;
  }

  function statusPill(booking) {
    if (booking.boardingStatus === 'boarded') {
      return '<span class="status-pill"><span class="pulse" aria-hidden="true"></span>Boarded</span>';
    }
    return '<span class="status-pill"><span class="pulse" aria-hidden="true"></span>Paid · ready to board</span>';
  }

  function errorMarkup(message) {
    return `<section class="bus-pass-message">
      <p class="eyebrow"><span>!</span> Boarding pass</p>
      <h1>That pass<br><em>could not be issued.</em></h1>
      <p>${esc(message)}</p>
      <a class="btn btn-primary btn-small" href="/bus">Back to the bus tracker</a>
    </section>`;
  }

  async function load() {
    if (!ref || !token) {
      root.innerHTML = errorMarkup('The boarding pass link is missing its booking reference or secure token.');
      return;
    }

    try {
      const response = await fetch(`/api/bus/bookings/${encodeURIComponent(ref)}/pass?token=${encodeURIComponent(token)}`, {
        headers: { Accept: 'application/json' }
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'The boarding pass could not be loaded.');

      const booking = payload.booking || {};
      const journey = booking.journey || {};
      const company = booking.company || {};
      const bus = booking.bus || {};
      const timeZone = journey.timezone || 'UTC';
      const balance = Math.max(0, Number(booking.ticketPrice || 0) - Number(booking.amountPaid || 0));
      const verifyUrl = `${location.origin}/api/bus/bookings/${encodeURIComponent(booking.reference)}/verify?token=${encodeURIComponent(token)}`;
      const qr = `https://api.qrserver.com/v1/create-qr-code/?size=280x280&data=${encodeURIComponent(verifyUrl)}`;

      document.title = `${booking.reference} — boarding pass`;

      root.innerHTML = `
        ${watermarkMarkup()}
        <article class="dossier bus-pass">
          <header class="dossier-masthead">
            <div>
              <p class="print-brand">airopack</p>
              <div class="bus-operator-brand">
                <span class="bus-operator-logo">${company.logo ? `<img src="${esc(company.logo)}" alt="">` : esc((company.name || 'BO').slice(0, 2).toUpperCase())}</span>
                <span class="mono">${esc(company.name || 'Bus operator')}</span>
              </div>
              <p class="eyebrow"><span>BP</span> Passenger boarding pass</p>
              <h1 class="dossier-title">${esc(booking.reference)}</h1>
              <p class="dossier-sub">${esc(company.name || 'Bus operator')} · ${esc(journey.code || booking.journeyCode || '')} · ${esc(journey.origin || '')} → ${esc(journey.destination || '')}</p>
            </div>
            <div class="bus-pass-status">
              ${statusPill(booking)}
              <div class="dossier-actions no-print">
                <button type="button" class="btn btn-primary btn-small" id="print-pass">Print / save PDF</button>
                <a class="btn btn-ghost btn-small" href="/bus-status.html?ref=${encodeURIComponent(booking.reference)}">Check public status</a>
              </div>
            </div>
          </header>

          <dl class="meta-strip">
            <div><dt>Booking reference</dt><dd>${esc(booking.reference)}</dd></div>
            <div><dt>Payment</dt><dd>${esc(String(booking.paymentStatus || '').toUpperCase())}</dd></div>
            <div><dt>Seat</dt><dd>${esc(booking.seat || '—')}</dd></div>
            <div><dt>Bus</dt><dd>${esc(bus.registration || bus.code || '—')}</dd></div>
            <div><dt>Operator</dt><dd>${esc(company.name || '—')}</dd></div>
            <div><dt>Boarding</dt><dd>${esc(booking.boardingStatus === 'boarded' ? 'Boarded' : 'Not yet boarded')}</dd></div>
          </dl>

          <section class="block">
            <p class="block-label"><b>01</b>Journey<br>Route and schedule</p>
            <div>
              <h2>${esc(journey.origin || 'Departure')} to ${esc(journey.destination || 'Destination')}</h2>
              <p class="block-intro">${esc(company.name || 'Bus operator')} · ${esc(bus.type || 'Coach service')} · ${esc(journey.code || '')}</p>
              <div class="route bus-route-card">
                <div class="route-top">
                  <span>${esc(booking.boardingTerminal || journey.origin || 'Departure terminal')}</span>
                  <span>${esc(bus.capacity ? `${bus.capacity} seats` : 'Scheduled service')}</span>
                </div>
                <div class="route-main">
                  <div class="endpoint">
                    <div class="endpoint-code">${esc(timeOnly(journey.departureAt, timeZone))}</div>
                    <div class="endpoint-city">${esc(journey.origin || 'Departure')}</div>
                    <div class="endpoint-airport">Departure terminal</div>
                    <div class="endpoint-meta">
                      <span>${esc(dateOnly(journey.departureAt, timeZone))}</span>
                      <span>${esc(journey.code || '')}</span>
                    </div>
                  </div>
                  <div class="route-mid" aria-hidden="true">
                    <svg viewBox="0 0 104 26" fill="none"><path d="M3 21C26 4 76 4 101 17" stroke="currentColor" stroke-width="1.7" stroke-dasharray="5 4"/><circle cx="3" cy="21" r="3" fill="currentColor"/><circle cx="101" cy="17" r="3" fill="currentColor"/><path d="M46 15h13v6H46z" fill="currentColor"/><circle cx="49" cy="23" r="2" fill="currentColor"/><circle cx="56" cy="23" r="2" fill="currentColor"/></svg>
                    <span class="route-duration">Scheduled coach</span>
                  </div>
                  <div class="endpoint endpoint--arrival">
                    <div class="endpoint-code">${esc(timeOnly(journey.arrivalAt, timeZone))}</div>
                    <div class="endpoint-city">${esc(journey.destination || 'Destination')}</div>
                    <div class="endpoint-airport">Arrival terminal</div>
                    <div class="endpoint-meta">
                      <span>${esc(dateOnly(journey.arrivalAt, timeZone))}</span>
                      <span>${esc(journey.code || '')}</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <section class="block">
            <p class="block-label"><b>02</b>Passenger<br>Travel details</p>
            <div>
              <div class="passenger">
                <div class="passenger-head">
                  <p class="passenger-name">${esc(booking.passengerName || 'Passenger')}</p>
                  <span class="passenger-role">Seat ${esc(booking.seat || '—')}</span>
                </div>
                <dl class="passenger-grid">
                  <div><dt>Seat</dt><dd>${esc(booking.seat || '—')}</dd></div>
                  <div><dt>Boarding terminal</dt><dd>${esc(booking.boardingTerminal || journey.origin || '—')}</dd></div>
                  <div><dt>Bus</dt><dd>${esc(bus.registration || bus.code || '—')}</dd></div>
                  <div><dt>Vehicle type</dt><dd>${esc(bus.type || '—')}</dd></div>
                  <div><dt>Operator</dt><dd>${esc(company.name || '—')}</dd></div>
                </dl>
              </div>
            </div>
          </section>

          <section class="block">
            <p class="block-label"><b>03</b>Payment<br>Fare receipt</p>
            <div>
              <div class="fare">
                <div class="fare-row"><span>Ticket price</span><span>${esc(money(booking.ticketPrice, booking.currency))}</span></div>
                <div class="fare-row"><span>Amount received</span><span>${esc(money(booking.amountPaid, booking.currency))}</span></div>
                <div class="fare-row"><span>Balance</span><span>${esc(money(balance, booking.currency))}</span></div>
                <div class="fare-row"><span>Payment method</span><span>${esc(String(booking.paymentMethod || '—').replace(/_/g, ' '))}</span></div>
                <div class="fare-row"><span>Transaction reference</span><span>${esc(booking.transactionRef || '—')}</span></div>
                <div class="fare-row"><span>Payment status</span><span>${esc(String(booking.paymentStatus || '').toUpperCase())}</span></div>
              </div>
              <div class="fare-total">
                <span>Amount paid</span>
                <span>${esc(money(booking.amountPaid, booking.currency))}</span>
              </div>
              <p class="fare-notes">This boarding pass is valid only after the operator confirms the required payment. Present the QR code to staff at the boarding terminal.</p>
            </div>
          </section>

          <section class="block">
            <p class="block-label"><b>04</b>Verification<br>Staff scan</p>
            <div>
              <div class="bus-verify">
                <div class="bus-qr">
                  <img src="${qr}" alt="QR code to verify boarding pass ${esc(booking.reference)}" width="140" height="140">
                </div>
                <div>
                  <h2>Scan to verify this pass.</h2>
                  <p>The QR code contains only a secure verification link. It does not contain the passenger name, phone, seat or payment details. Staff scan it to confirm the booking and journey.</p>
                  <p class="mono">Reference ${esc(booking.reference)} · Pass token protected</p>
                </div>
              </div>
            </div>
          </section>

          <footer class="dossier-foot">
            ${barcodeMarkup(booking.reference)}
            <p class="mono">Issued ${esc(moment(booking.createdAt, timeZone))} · AiroPack bus desk</p>
          </footer>
        </article>`;

      document.getElementById('print-pass')?.addEventListener('click', () => window.print());
    } catch (error) {
      root.innerHTML = errorMarkup(error.message);
    }
  }

  load();
})();
