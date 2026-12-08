(function () {
  const params = new URLSearchParams(location.search);
  const ref = params.get('ref');
  const token = params.get('token');
  const card = document.getElementById('pass-card');

  function field(label, value) {
    return `<div class="pass-field"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value || '—')}</strong></div>`;
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  }

  async function load() {
    if (!ref || !token) {
      card.innerHTML = '<p>Missing boarding pass reference or token.</p>';
      return;
    }
    try {
      const response = await fetch(`/api/bus/bookings/${encodeURIComponent(ref)}/pass?token=${encodeURIComponent(token)}`, { headers: { Accept: 'application/json' } });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Unable to load boarding pass.');
      const booking = payload.booking;
      const journey = booking.journey || {};
      const company = booking.company || {};
      const bus = booking.bus || {};
      const verifyUrl = `${location.origin}/api/bus/bookings/${encodeURIComponent(booking.reference)}/verify?token=${encodeURIComponent(token)}`;
      const qr = `https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(verifyUrl)}`;
      card.innerHTML = `
        <div class="pass-head">
          <div>
            <div class="pass-logo">${escapeHtml(company.name || 'Bus Operator')}</div>
            <div style="font-size:12px;color:#6b7280">${escapeHtml(company.code || '')}</div>
          </div>
          <div style="text-align:right">
            <div class="pass-ref">${escapeHtml(booking.reference)}</div>
            <span class="pass-status">${escapeHtml(String(booking.paymentStatus || '').toUpperCase())}</span>
          </div>
        </div>
        <div class="pass-grid">
          ${field('Passenger', booking.passengerName)}
          ${field('Bus', bus.registration || bus.code || '—')}
          ${field('Operator', company.name || '—')}
          ${field('Route', `${journey.origin || ''} → ${journey.destination || ''}`)}
          ${field('Departure', `${journey.departureAt || ''}`)}
          ${field('Arrival', `${journey.arrivalAt || ''}`)}
          ${field('Boarding terminal', booking.boardingTerminal || journey.origin || '—')}
          ${field('Seat', booking.seat || '—')}
          ${field('Ticket price', `${booking.currency || 'USD'} ${Number(booking.ticketPrice || 0).toFixed(2)}`)}
          ${field('Amount paid', `${booking.currency || 'USD'} ${Number(booking.amountPaid || 0).toFixed(2)}`)}
        </div>
        <div class="pass-qr">
          <img src="${qr}" alt="Boarding pass QR code" width="180" height="180">
          <div>
            <p style="margin:0 0 6px;font-weight:600">Scan to verify boarding</p>
            <p style="margin:0;font-size:12px;color:#6b7280">This QR code contains no personal data. Staff scan it to confirm the booking.</p>
          </div>
        </div>
        <div class="pass-actions">
          <button type="button" onclick="window.print()">Print boarding pass</button>
          <button type="button" onclick="window.close()">Close</button>
        </div>`;
    } catch (error) {
      card.innerHTML = `<p>${escapeHtml(error.message)}</p>`;
    }
  }

  load();
})();