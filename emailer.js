const EMAIL_BASE = (process.env.INTEGRATION_PROXY_URL || 'https://integrations.emergentagent.com').replace(/\/$/, '');

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

async function sendTransactionalEmail({ to, subject, message }) {
  const key = process.env.EMERGENT_EMAIL_KEY;
  if (!key) return { sent: false, reason: 'email_not_configured' };
  const brand = 'FAC-CON';
  const html = `<table role="presentation" width="100%"><tr><td style="padding:24px;font-family:Arial,sans-serif;color:#13203b"><p>${escapeHtml(message)}</p><p style="font-size:12px;color:#586480">Sent by ${brand}. We never ask for your password by email.</p></td></tr></table>`;
  const response = await fetch(`${EMAIL_BASE}/api/v1/email/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Email-Key': key },
    body: JSON.stringify({ to: [to], subject, html, from_name: brand })
  });
  if (!response.ok) throw new Error('Transactional email is temporarily unavailable');
  return { sent: true, id: (await response.json()).id || '' };
}

module.exports = { sendTransactionalEmail };
