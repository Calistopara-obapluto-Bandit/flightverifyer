'use strict';

(function () {
  const form = document.getElementById('status-form');
  const input = document.getElementById('ref');
  const result = document.getElementById('result');
  const reset = document.getElementById('status-reset');

  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[character]));

  function showResult(status, label, route, journeyStatus) {
    const invalid = status === 'invalid';
    const boarded = status === 'boarded';
    result.hidden = false;
    result.className = `bus-status-result${invalid ? ' bus-status-result--invalid' : ''}`;
    result.innerHTML = `
      <div class="result-top">
        <span class="status-pill ${invalid ? 'status-pill--invalid' : boarded ? '' : 'status-pill--pending'}">
          <span class="pulse" aria-hidden="true"></span>${esc(label)}
        </span>
        <p class="mono">Boarding ledger · public view</p>
      </div>
      <h2>${invalid ? 'No valid boarding pass.' : esc(route || 'Route unavailable')}</h2>
      ${invalid ? '<p class="result-route">This reference is not a valid boarding pass, or the ticket has been cancelled.</p>' : `
        <dl class="result-meta">
          <div><dt>Boarding status</dt><dd>${esc(label)}</dd></div>
          <div><dt>Journey status</dt><dd>${esc(journeyStatus || '—')}</dd></div>
        </dl>`}
      <p class="result-privacy">For privacy, this page does not show passenger, seat or payment details.</p>`;
  }

  async function check(reference) {
    const value = String(reference || '').trim().toUpperCase();
    if (!value) return;
    result.hidden = false;
    result.className = 'bus-status-result';
    result.innerHTML = '<p class="mono">Checking the boarding ledger…</p>';
    try {
      const response = await fetch(`/api/bus/boarding-status/${encodeURIComponent(value)}`, {
        headers: { Accept: 'application/json' }
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        showResult('invalid', 'Invalid or Cancelled Ticket');
        return;
      }
      showResult(payload.status, payload.label, payload.route, payload.journeyStatus);
    } catch {
      showResult('invalid', 'Invalid or Cancelled Ticket');
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    check(input.value);
  });

  reset?.addEventListener('click', () => {
    input.value = '';
    result.hidden = true;
    result.innerHTML = '';
    input.focus();
  });

  const prefilled = new URLSearchParams(location.search).get('ref');
  if (prefilled) {
    input.value = prefilled;
    check(prefilled);
  }
})();
