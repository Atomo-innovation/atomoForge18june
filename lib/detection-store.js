const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const detectionConfig = require('./detection-config');
const cameraStore = require('./camera-store');

const STORE_PATH = path.join(__dirname, '..', 'data', 'detection-models.json');

const EVENT_TEMPLATES = {
  person: ['Person detected', 'Perimeter breach', 'Loitering alert', 'Motion in zone'],
  'fire-smoke': ['Smoke signature', 'Heat anomaly', 'Fire risk elevated', 'Smoke plume detected'],
  face: ['Face detected', 'Watchlist match', 'Unknown face', 'Face track started'],
  safety: ['PPE missing — helmet', 'PPE missing — vest', 'Safety zone breach', 'Compliance OK'],
};

function ensureStore() {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  if (!fs.existsSync(STORE_PATH)) {
    const models = {};
    for (const slug of detectionConfig.listSlugs()) {
      models[slug] = defaultModelState(slug);
    }
    fs.writeFileSync(STORE_PATH, JSON.stringify({ models }, null, 2));
  }
}

function defaultModelState(slug) {
  const tab = detectionConfig.getTab(slug);
  const alerts = {};
  (tab?.alertOptions || []).forEach((a) => {
    alerts[a.id] = false;
  });
  return {
    inferenceRunning: false,
    confidence: 0.7,
    fpsRate: 15,
    resolution: '1920x1080',
    assignedCameraIds: [],
    zones: [{ id: randomUUID(), name: 'Default zone', enabled: true }],
    alerts,
  };
}

function readStore() {
  ensureStore();
  try {
    const raw = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return raw.models && typeof raw.models === 'object' ? raw.models : {};
  } catch {
    return {};
  }
}

function writeStore(models) {
  ensureStore();
  fs.writeFileSync(STORE_PATH, JSON.stringify({ models }, null, 2));
}

function getModelState(slug) {
  const models = readStore();
  if (!models[slug]) {
    models[slug] = defaultModelState(slug);
    writeStore(models);
  }
  return { ...models[slug] };
}

function saveModelState(slug, patch) {
  const models = readStore();
  const current = models[slug] || defaultModelState(slug);
  models[slug] = { ...current, ...patch };
  writeStore(models);
  return models[slug];
}

function generateEvents(slug, count = 8) {
  const templates = EVENT_TEMPLATES[slug] || ['Detection event'];
  const severities = ['info', 'warning', 'critical', 'success'];
  const cameras = cameraStore.listCameras();
  const now = Date.now();

  return Array.from({ length: count }, (_, i) => {
    const cam = cameras[i % Math.max(cameras.length, 1)];
    const minsAgo = i * 7 + Math.floor(Math.random() * 5);
    const at = new Date(now - minsAgo * 60000);
    const id = `evt-${slug}-${i + 1}`;
    return {
      id,
      title: templates[i % templates.length],
      camera: cam?.name || 'Unknown camera',
      cameraId: cam?.id || null,
      location: cam?.location || 'Unknown location',
      zone: cam?.zoneFloor || cam?.group || '—',
      severity: severities[i % severities.length],
      confidence: Math.round((0.55 + Math.random() * 0.4) * 100) / 100,
      time: at.toISOString(),
      timeLabel: at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      dateLabel: at.toLocaleDateString([], { month: 'short', day: 'numeric' }),
      imageUrl: `/api/detection/events/${encodeURIComponent(id)}/snapshot`,
    };
  });
}

function generateLogs(slug, running) {
  const tab = detectionConfig.getTab(slug);
  const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
  const lines = [
    `[${stamp()}] Model ${tab.modelName} ${running ? 'inference active' : 'inference stopped'}`,
    `[${stamp()}] Pipeline loaded — ${tab.modelVersion}`,
    `[${stamp()}] Assigned cameras synced`,
    `[${stamp()}] Zone configuration validated`,
    `[${stamp()}] Alert rules applied`,
  ];
  if (running) {
    lines.unshift(`[${stamp()}] Frame batch processed — ${12 + Math.floor(Math.random() * 8)} detections`);
  }
  return lines;
}

function buildReport(slug, state) {
  const events = generateEvents(slug, 24);
  const today = events.filter((e) => {
    const d = new Date(e.time);
    const n = new Date();
    return d.toDateString() === n.toDateString();
  });
  return {
    eventsToday: today.length,
    avgConfidence:
      events.length > 0
        ? Math.round((events.reduce((s, e) => s + e.confidence, 0) / events.length) * 100)
        : 0,
    activeCameras: state.assignedCameraIds.length,
    inferenceUptime: state.inferenceRunning ? '2h 14m' : '—',
  };
}

function getPayload(slug) {
  const tab = detectionConfig.getTab(slug);
  if (!tab) return null;

  const state = getModelState(slug);
  const allCameras = cameraStore.listCameras();
  const assigned = state.assignedCameraIds
    .map((id) => allCameras.find((c) => c.id === id))
    .filter(Boolean);
  const unassigned = allCameras.filter((c) => !state.assignedCameraIds.includes(c.id));

  return {
    tab,
    state,
    assignedCameras: assigned,
    availableCameras: unassigned,
    events: generateEvents(slug, 10),
    logs: generateLogs(slug, state.inferenceRunning),
    report: buildReport(slug, state),
  };
}

function assignCamera(slug, cameraId) {
  const tab = detectionConfig.getTab(slug);
  if (!tab) return { ok: false, error: 'Unknown detection model' };

  const camera = cameraStore.getCamera(cameraId);
  if (!camera) return { ok: false, error: 'Camera not found' };

  const state = getModelState(slug);
  if (!state.assignedCameraIds.includes(cameraId)) {
    state.assignedCameraIds.push(cameraId);
    saveModelState(slug, { assignedCameraIds: state.assignedCameraIds });
  }

  const aiModels = Array.isArray(camera.aiModels) ? [...camera.aiModels] : [];
  if (!aiModels.includes(tab.aiModelId)) {
    aiModels.push(tab.aiModelId);
    cameraStore.updateCamera(cameraId, { aiModels });
  }

  return { ok: true, payload: getPayload(slug) };
}

function unassignCamera(slug, cameraId) {
  const tab = detectionConfig.getTab(slug);
  if (!tab) return { ok: false, error: 'Unknown detection model' };

  const state = getModelState(slug);
  state.assignedCameraIds = state.assignedCameraIds.filter((id) => id !== cameraId);
  saveModelState(slug, { assignedCameraIds: state.assignedCameraIds });

  const camera = cameraStore.getCamera(cameraId);
  if (camera && Array.isArray(camera.aiModels)) {
    const aiModels = camera.aiModels.filter((id) => id !== tab.aiModelId);
    cameraStore.updateCamera(cameraId, { aiModels });
  }

  return { ok: true, payload: getPayload(slug) };
}

function setInference(slug, running) {
  saveModelState(slug, { inferenceRunning: Boolean(running) });
  return getPayload(slug);
}

function updateSettings(slug, body) {
  const allowed = ['confidence', 'fpsRate', 'resolution', 'zones', 'alerts'];
  const patch = {};
  for (const key of allowed) {
    if (body[key] !== undefined) patch[key] = body[key];
  }
  if (patch.confidence !== undefined) {
    patch.confidence = Math.max(0.1, Math.min(0.99, Number(patch.confidence)));
  }
  if (patch.fpsRate !== undefined) {
    patch.fpsRate = Math.max(1, Math.min(60, Math.round(Number(patch.fpsRate))));
  }
  saveModelState(slug, patch);
  return getPayload(slug);
}

function exportData(slug, format) {
  const payload = getPayload(slug);
  if (!payload) return null;

  if (format === 'json') {
    return {
      contentType: 'application/json',
      filename: `${slug}-detection-export.json`,
      body: JSON.stringify(
        {
          model: payload.tab,
          settings: payload.state,
          assignedCameras: payload.assignedCameras,
          events: payload.events,
          report: payload.report,
          exportedAt: new Date().toISOString(),
        },
        null,
        2
      ),
    };
  }

  const rows = [
    ['Time', 'Event', 'Camera', 'Severity', 'Confidence'],
    ...payload.events.map((e) => [e.timeLabel, e.title, e.camera, e.severity, String(e.confidence)]),
  ];
  const csv = rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
  return {
    contentType: 'text/csv',
    filename: `${slug}-events-export.csv`,
    body: csv,
  };
}

module.exports = {
  getPayload,
  assignCamera,
  unassignCamera,
  setInference,
  updateSettings,
  exportData,
  getSnapshotEvent,
};

function parseEventId(eventId) {
  const m = String(eventId).match(/^evt-(.+)-(\d+)$/);
  if (!m) return null;
  return { slug: m[1], index: Number(m[2]) };
}

function getSnapshotEvent(eventId) {
  const parsed = parseEventId(eventId);
  if (!parsed || !detectionConfig.getTab(parsed.slug)) return null;

  const templates = EVENT_TEMPLATES[parsed.slug] || ['Detection event'];
  const severities = ['info', 'warning', 'critical', 'success'];
  const cameras = cameraStore.listCameras();
  const cam = cameras[(parsed.index - 1) % Math.max(cameras.length, 1)];
  const seed = parsed.index * 997 + parsed.slug.length * 13;
  const minsAgo = (parsed.index - 1) * 7 + (seed % 5);
  const at = new Date(Date.now() - minsAgo * 60000);

  return {
    id: eventId,
    title: templates[(parsed.index - 1) % templates.length],
    camera: cam?.name || 'Unknown camera',
    location: cam?.location || 'Unknown location',
    severity: severities[(parsed.index - 1) % severities.length],
    confidence: Math.round((0.55 + (seed % 40) / 100) * 100) / 100,
    timeLabel: at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  };
}
