const slug = document.body.dataset.detectionSlug;
let payload = null;
let previewCameraId = null;
let refreshTimer = null;
let eventSearchQuery = '';

function sessionUrl(path) {
  const sid = sessionStorage.getItem('atomoSessionId');
  return sid ? `${path}?sessionId=${encodeURIComponent(sid)}` : path;
}

function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 2600);
}

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function severityBadge(sev) {
  const map = {
    critical: 'ov-badge-error',
    warning: 'ov-badge-accent',
    success: 'ov-badge-success',
    info: 'ov-badge-gold',
  };
  return map[sev] || 'ov-badge-gold';
}

function statusBadge(running) {
  return running
    ? '<span class="ov-badge ov-badge-success">Running</span>'
    : '<span class="ov-badge ov-badge-error">Stopped</span>';
}

function renderAssignedCameras() {
  const cams = payload?.assignedCameras || [];
  if (!cams.length) {
    return '<p class="ov-det-empty">No cameras assigned to this model yet.</p>';
  }
  return cams
    .map(
      (cam) => `
    <div class="ov-det-assigned-row">
      <div>
        <div class="ov-det-assigned-name">${esc(cam.name)}</div>
        <div class="ov-det-assigned-meta">${esc(cam.location || 'No location')} · ${esc(cam.resolution || '—')}</div>
      </div>
      <div class="ov-det-assigned-actions">
        <!-- Preview hidden — use Camera management for stream view -->
        <!-- <button type="button" class="ov-quick-btn" data-action="preview-camera" data-id="${cam.id}">Preview</button> -->
        <button type="button" class="ov-quick-btn ov-det-remove-btn" data-action="remove-camera" data-id="${cam.id}">Remove</button>
      </div>
    </div>`
    )
    .join('');
}

function renderAddCameraSelect() {
  const available = payload?.availableCameras || [];
  if (!available.length) {
    return '<p class="ov-det-empty">All registered cameras are already assigned.</p>';
  }
  return `
    <div class="ov-det-add-cam-row">
      <select id="detAddCameraSelect" class="ov-det-select" aria-label="Select camera to assign">
        <option value="">Choose a camera…</option>
        ${available.map((c) => `<option value="${c.id}">${esc(c.name)} — ${esc(c.location || 'No location')}</option>`).join('')}
      </select>
      <button type="button" class="ov-cam-add-btn" id="detAddCameraBtn">Add to model</button>
    </div>`;
}

function renderZones() {
  const zones = payload?.state?.zones || [];
  return zones
    .map(
      (z, i) => `
    <div class="ov-det-zone-row" data-zone-index="${i}">
      <input type="text" class="ov-det-input" data-zone-name value="${esc(z.name)}" aria-label="Zone name">
      <label class="ov-cam-check-inline">
        <input type="checkbox" data-zone-enabled ${z.enabled ? 'checked' : ''}>
        <span>Enabled</span>
      </label>
      <button type="button" class="ov-quick-btn" data-action="remove-zone" data-index="${i}">Remove</button>
    </div>`
    )
    .join('');
}

function renderAlerts() {
  const options = payload?.tab?.alertOptions || [];
  const alerts = payload?.state?.alerts || {};
  return options
    .map(
      (opt) => `
    <label class="ov-det-alert-item">
      <input type="checkbox" data-alert-id="${opt.id}" ${alerts[opt.id] ? 'checked' : ''}>
      <span>${esc(opt.label)}</span>
    </label>`
    )
    .join('');
}

function eventImageUrl(event) {
  const base = event.imageUrl || `/api/detection/events/${encodeURIComponent(event.id)}/snapshot`;
  return sessionUrl(base);
}

function eventSearchText(event) {
  return [
    event.title,
    event.camera,
    event.location,
    event.zone,
    event.severity,
    event.timeLabel,
    event.dateLabel,
    String(Math.round((event.confidence || 0) * 100)),
    event.id,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function getFilteredEvents() {
  const events = payload?.events || [];
  const q = eventSearchQuery.trim().toLowerCase();
  if (!q) return events;
  return events.filter((e) => eventSearchText(e).includes(q));
}

function updateEventCountLabel() {
  const total = payload?.events?.length || 0;
  const shown = getFilteredEvents().length;
  const sub = document.getElementById('detEventCountLabel');
  if (!sub) return;

  if (eventSearchQuery.trim()) {
    sub.textContent = `${shown} of ${total} event${total === 1 ? '' : 's'} shown`;
    return;
  }

  sub.textContent = total
    ? `${total} recent detection event${total === 1 ? '' : 's'}`
    : 'No detection events yet';
}

function renderEventCards(events) {
  if (!events.length) {
    const q = eventSearchQuery.trim();
    return q
      ? `<p class="ov-det-empty">No events match “${esc(q)}”.</p>`
      : '<p class="ov-det-empty">No detection events yet.</p>';
  }

  return `
    <div class="ov-det-gallery" role="list">
      ${events
        .map(
          (e) => `
      <article class="ov-det-event-card" role="listitem" data-event-id="${esc(e.id)}" tabindex="0">
        <button type="button" class="ov-det-event-thumb-btn" data-action="open-event" data-event-id="${esc(e.id)}" aria-label="View detection: ${esc(e.title)}">
          <div class="ov-det-event-thumb">
            <img
              src="${eventImageUrl(e)}"
              alt="Detection snapshot: ${esc(e.title)}"
              class="ov-det-event-img"
              loading="lazy"
              decoding="async"
            >
            <div class="ov-det-event-thumb-overlay">
              <span class="ov-badge ${severityBadge(e.severity)}">${esc(e.severity)}</span>
              <span class="ov-det-event-conf ov-mono">${Math.round(e.confidence * 100)}%</span>
            </div>
            <span class="ov-det-event-time-badge ov-mono">${esc(e.timeLabel)}</span>
          </div>
        </button>
        <div class="ov-det-event-details">
          <h4 class="ov-det-event-title">${esc(e.title)}</h4>
          <dl class="ov-det-event-meta">
            <div class="ov-det-event-meta-row">
              <dt>Camera</dt>
              <dd>${esc(e.camera)}</dd>
            </div>
            <div class="ov-det-event-meta-row">
              <dt>Location</dt>
              <dd>${esc(e.location || '—')}</dd>
            </div>
            <div class="ov-det-event-meta-row">
              <dt>Zone</dt>
              <dd>${esc(e.zone || '—')}</dd>
            </div>
            <div class="ov-det-event-meta-row">
              <dt>Captured</dt>
              <dd>${esc(e.dateLabel || '')} · ${esc(e.timeLabel)}</dd>
            </div>
          </dl>
        </div>
      </article>`
        )
        .join('')}
    </div>`;
}

function renderEventsLightbox() {
  return `
    <div class="ov-det-event-lightbox" id="detEventLightbox" hidden>
      <div class="ov-det-event-lightbox-backdrop" data-action="close-event"></div>
      <div class="ov-det-event-lightbox-dialog" role="dialog" aria-modal="true" aria-labelledby="detEventLightboxTitle">
        <button type="button" class="ov-modal-close ov-det-event-lightbox-close" data-action="close-event" aria-label="Close">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
        <div class="ov-det-event-lightbox-media" id="detEventLightboxMedia"></div>
        <div class="ov-det-event-lightbox-info" id="detEventLightboxInfo"></div>
      </div>
    </div>`;
}

function renderEventsSearchBar() {
  return `
    <label class="ov-search ov-det-events-search">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
      <input
        type="search"
        id="detEventSearch"
        placeholder="Search by event, camera, location, zone, severity…"
        value="${esc(eventSearchQuery)}"
        aria-label="Search detection events"
        autocomplete="off"
      >
    </label>`;
}

function refreshEventsGallery() {
  const host = document.getElementById('detEventsGalleryHost');
  if (host) host.innerHTML = renderEventCards(getFilteredEvents());
  updateEventCountLabel();
  wireGalleryEvents();
}

function renderEventsGallery() {
  return `${renderEventCards(getFilteredEvents())}${renderEventsLightbox()}`;
}

function openEventLightbox(eventId) {
  const event = (payload?.events || []).find((e) => e.id === eventId);
  const box = document.getElementById('detEventLightbox');
  if (!event || !box) return;

  const media = document.getElementById('detEventLightboxMedia');
  const info = document.getElementById('detEventLightboxInfo');
  if (media) {
    media.innerHTML = `<img src="${eventImageUrl(event)}" alt="Detection snapshot: ${esc(event.title)}" class="ov-det-event-lightbox-img">`;
  }
  if (info) {
    info.innerHTML = `
      <h3 id="detEventLightboxTitle" class="ov-det-event-lightbox-title">${esc(event.title)}</h3>
      <div class="ov-det-event-lightbox-badges">
        <span class="ov-badge ${severityBadge(event.severity)}">${esc(event.severity)}</span>
        <span class="ov-badge ov-badge-gold ov-mono">${Math.round(event.confidence * 100)}% confidence</span>
      </div>
      <dl class="ov-det-event-meta ov-det-event-meta-lightbox">
        <div class="ov-det-event-meta-row"><dt>Camera</dt><dd>${esc(event.camera)}</dd></div>
        <div class="ov-det-event-meta-row"><dt>Location</dt><dd>${esc(event.location || '—')}</dd></div>
        <div class="ov-det-event-meta-row"><dt>Zone</dt><dd>${esc(event.zone || '—')}</dd></div>
        <div class="ov-det-event-meta-row"><dt>Captured</dt><dd>${esc(event.dateLabel || '')} · ${esc(event.timeLabel)}</dd></div>
      </dl>`;
  }

  box.hidden = false;
  box.classList.add('is-open');
  document.body.classList.add('ov-modal-open');
}

function closeEventLightbox() {
  const box = document.getElementById('detEventLightbox');
  if (!box) return;
  box.hidden = true;
  box.classList.remove('is-open');
  document.body.classList.remove('ov-modal-open');
}

function renderEventsTable() {
  return renderEventsGallery();
}

function renderLogs() {
  const logs = payload?.logs || [];
  return `<div class="ov-det-logs">${logs.map((line) => `<div class="ov-det-log-line">${esc(line)}</div>`).join('')}</div>`;
}

function renderPreview() {
  const cams = payload?.assignedCameras || [];
  const selected = cams.find((c) => c.id === previewCameraId) || cams[0] || null;
  if (!selected) {
    return `
      <div class="ov-det-preview ov-det-preview-empty">
        <div class="ov-det-preview-placeholder">Assign a camera to view live preview</div>
      </div>`;
  }
  previewCameraId = selected.id;
  return `
    <div class="ov-det-preview">
      <div class="ov-det-preview-frame">
        <div class="ov-det-preview-sim" aria-hidden="true"></div>
        <div class="ov-det-preview-overlay">
          <span class="ov-badge ov-badge-success">LIVE</span>
          <span>${esc(selected.name)}</span>
        </div>
      </div>
      <div class="ov-det-preview-meta">
        <span>${esc(selected.resolution || '—')} · ${selected.fpsLimit || '—'} fps</span>
        <a href="${sessionUrl(`/cameras/${encodeURIComponent(selected.id)}`)}" class="ov-det-preview-link">Open full view</a>
      </div>
    </div>`;
}

function renderReports() {
  const r = payload?.report || {};
  return `
    <div class="ov-det-report-grid">
      <div class="ov-det-report-card">
        <div class="ov-det-report-val">${r.eventsToday ?? 0}</div>
        <div class="ov-det-report-label">Events today</div>
      </div>
      <div class="ov-det-report-card">
        <div class="ov-det-report-val">${r.avgConfidence ?? 0}%</div>
        <div class="ov-det-report-label">Avg confidence</div>
      </div>
      <div class="ov-det-report-card">
        <div class="ov-det-report-val">${r.activeCameras ?? 0}</div>
        <div class="ov-det-report-label">Active cameras</div>
      </div>
      <div class="ov-det-report-card">
        <div class="ov-det-report-val ov-det-report-sm">${esc(r.inferenceUptime || '—')}</div>
        <div class="ov-det-report-label">Inference uptime</div>
      </div>
    </div>`;
}

function renderModelCard() {
  const root = document.getElementById('modelControl');
  if (!root || !payload) return;

  const events = payload.events || [];
  const eventCountLabel = events.length
    ? `${events.length} recent detection event${events.length === 1 ? '' : 's'}`
    : 'No detection events yet';

  root.innerHTML = `
    <article class="ov-card ov-det-events">
      <div class="ov-det-events-inner">
        <div class="ov-merged-head ov-det-events-head">
          <div>
            <div class="ov-stat-headline ov-det-events-title">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 3v18h18"/><path d="m7 16 4-5 4 3 5-7"/></svg>
              <span>Events</span>
            </div>
            <div class="ov-merged-sub" id="detEventCountLabel">${eventCountLabel}</div>
          </div>
        </div>

        <div class="ov-merged-divider" aria-hidden="true"></div>

        <div class="ov-det-events-body" id="detEvents">
          ${renderEventsSearchBar()}
          <div id="detEventsGalleryHost">${renderEventCards(getFilteredEvents())}</div>
          ${renderEventsLightbox()}
        </div>
      </div>
      <div class="ov-merged-accent" aria-hidden="true"></div>
    </article>`;

  wireGalleryEvents();
  updateEventCountLabel();
}

function wireGalleryEvents() {
  const search = document.getElementById('detEventSearch');
  if (search && search.dataset.bound !== 'true') {
    search.dataset.bound = 'true';
    search.addEventListener('input', () => {
      eventSearchQuery = search.value;
      refreshEventsGallery();
    });
    search.addEventListener('search', () => {
      eventSearchQuery = search.value;
      refreshEventsGallery();
    });
  }
  document.querySelectorAll('[data-action="open-event"]').forEach((btn) => {
    btn.addEventListener('click', () => openEventLightbox(btn.dataset.eventId));
  });

  document.querySelectorAll('.ov-det-event-card').forEach((card) => {
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openEventLightbox(card.dataset.eventId);
      }
    });
  });

  document.querySelectorAll('[data-action="close-event"]').forEach((el) => {
    el.addEventListener('click', closeEventLightbox);
  });

  if (!document.body.dataset.detLightboxBound) {
    document.body.dataset.detLightboxBound = 'true';
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeEventLightbox();
    });
  }
}

/*
  Commented out — model controls only (use Camera management for streams)
  - Start / stop inference
  - Confidence threshold, FPS processing rate, Resolution setting
  - Zone configuration
  - Live preview + Preview button on assigned cameras
*/

async function apiPatch(body) {
  const res = await fetch(sessionUrl(`/api/detection/${slug}`), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error('Save failed');
  payload = await res.json();
}

async function saveSettings(patch) {
  try {
    await apiPatch(patch);
    showToast('Settings saved');
    renderModelCard();
  } catch {
    showToast('Could not save settings');
  }
}

function collectZones() {
  return Array.from(document.querySelectorAll('.ov-det-zone-row'))
    .map((row, i) => ({
      id: payload.state.zones[i]?.id || `zone-${i + 1}`,
      name: row.querySelector('[data-zone-name]')?.value || `Zone ${i + 1}`,
      enabled: Boolean(row.querySelector('[data-zone-enabled]')?.checked),
    }))
    .filter((z) => z.name.trim());
}

function collectAlerts() {
  const alerts = {};
  document.querySelectorAll('[data-alert-id]').forEach((el) => {
    alerts[el.dataset.alertId] = el.checked;
  });
  return alerts;
}

function wireModelEvents() {
  // Events card is read-only — no interactive controls
}

async function loadDetectionTab() {
  if (!slug) return;
  try {
    const res = await fetch(sessionUrl(`/api/detection/${slug}`));
    if (!res.ok) {
      window.location.href = '/overview';
      return;
    }
    payload = await res.json();
    document.title = `${payload.tab.pageTitle} — Atomo Forge`;
    renderModelCard();
  } catch {
    showToast('Failed to load detection tab');
  }
}

window.DetectionTab = { reload: loadDetectionTab };

function startRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(async () => {
    if (!slug || document.hidden) return;
    try {
      const res = await fetch(sessionUrl(`/api/detection/${slug}`));
      if (!res.ok) return;
      const next = await res.json();
      payload = next;
      const search = document.getElementById('detEventSearch');
      if (search) eventSearchQuery = search.value;
      refreshEventsGallery();
    } catch {
      /* ignore */
    }
  }, 8000);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    loadDetectionTab();
    startRefresh();
  });
} else {
  loadDetectionTab();
  startRefresh();
}
