(function () {
  const form = document.getElementById('status-form');
  const input = document.getElementById('ref');
  const result = document.getElementById('result');

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const ref = input.value.trim();
    if (!ref) return;
    result.hidden = false;
    result.innerHTML = 'Checking…';
    try {
      const response = await fetch(`/api/bus/boarding-status/${encodeURIComponent(ref)}`);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Unable to check status.');
      result.innerHTML = `<div class="status-label">${escapeHtml(payload.label)}</div>
        <p>${escapeHtml(payload.route || '')}</p>
        <p>Journey status: ${escapeHtml(payload.journeyStatus || '—')}</p>`;
    } catch (error) {
      result.innerHTML = `<div class="status-label">Invalid or Cancelled Ticket</div>`;
    }
  });
})();