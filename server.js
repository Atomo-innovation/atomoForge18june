const express = require('express');
const path = require('path');
const os = require('os');

const { getMeshcentralUrl, offlineLoginEnabled, singleUserPerDevice } = require('./lib/device-config');
const { proxyJson, checkHealth, isNetworkError } = require('./lib/meshcentral-client');
const meshcentralStatus = require('./lib/meshcentral-status');
const { login: authLogin, completeSignupBind } = require('./lib/auth-service');
const { canAutoInstall } = require('./lib/mesh-agent-install');
const { runAtomicRegistration } = require('./lib/registration-pipeline');
const { saveDeviceProfileToCloud } = require('./lib/meshcentral-register');
const deviceBinding = require('./lib/device-binding');
const deviceProfile = require('./lib/device-profile');
const session = require('./lib/session');
const masterControl = require('./lib/master-control');
const dashboardRbac = require('./lib/dashboard-rbac');
const overviewData = require('./lib/overview-data');
const appLayout = require('./lib/app-layout');
const cameraStore = require('./lib/camera-store');
const detectionConfig = require('./lib/detection-config');
const detectionStore = require('./lib/detection-store');
const { buildSnapshotSvg } = require('./lib/detection-snapshot');
const { validateCameraConfig } = require('./lib/camera-validation');
const { getLiveViewPayload } = require('./lib/camera-analytics');

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';

const meshcentralUrl = getMeshcentralUrl();
if (!meshcentralUrl) {
  console.error('meshcentralUrl is required in app-config.json (or set MESHCENTRAL_URL).');
  console.error('Example: "meshcentralUrl": "https://3.108.185.253:4434"');
  process.exit(1);
}

function getLocalIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return 'localhost';
}

const pendingSignups = new Map();

function normalizeUsername(username) {
  return String(username || '').trim().toLowerCase();
}

function platformBlockReason(state, { kind }) {
  if (!state?.platformEnabled) return `${kind} is currently disabled because the platform is turned off.`;
  if (state?.emergencyLockdown) return `${kind} is blocked due to emergency lockdown mode.`;
  if (kind === 'Registration' && state?.registrationDisabled) return 'Registration is currently disabled by platform administrators.';
  if (kind === 'Login' && state?.loginDisabled) return 'Login is currently disabled by platform administrators.';
  if (state?.apiDisabled) return 'APIs are currently disabled by platform administrators.';
  return `${kind} is currently unavailable due to platform policy.`;
}

function postLoginRedirect(sessRecord) {
  if (!sessRecord) return '/login';
  if (!deviceProfile.isUserOnboarded(sessRecord.meshUserId)) return '/device-registration';
  if (!session.isClusterRoleConfirmed(sessRecord.sessionId)) return '/cluster-role';
  ensureStandaloneSessionRole(sessRecord);
  const clusterMode = deviceProfile.getClusterMode();
  if (clusterMode === 'standalone') return '/overview';
  if (!session.isUserRoleConfirmed(sessRecord.sessionId)) return '/user-role';
  return '/overview';
}

function ensureStandaloneSessionRole(sessRecord) {
  if (!sessRecord) return;
  if (deviceProfile.getClusterMode() !== 'standalone') return;
  if (session.isUserRoleConfirmed(sessRecord.sessionId)) return;
  const roleId = dashboardRbac.getDefaultRoleIdForClusterMode('standalone');
  const role = dashboardRbac.setUserRole(sessRecord.meshUserId, roleId);
  session.confirmUserRole(sessRecord.sessionId, role.id);
}

function sendProxy(res, { status, data }) {
  return res.status(status).json(data);
}

function validateOnboardingEmail(sessRecord, formEmail) {
  const accountEmail = sessRecord.email;
  const normalizedForm = formEmail ? String(formEmail).trim() : null;

  if (accountEmail && normalizedForm) {
    if (!deviceProfile.emailsMatch(accountEmail, normalizedForm)) {
      return {
        ok: false,
        error: `Registration email must match your account email (${accountEmail}).`,
      };
    }
  } else if (accountEmail && !normalizedForm) {
    return {
      ok: false,
      error: `Enter your account email (${accountEmail}) to complete one-time device registration.`,
    };
  }

  return {
    ok: true,
    email: normalizedForm || accountEmail || null,
  };
}

function markOnboardingComplete(sessRecord, formEmail) {
  const validated = validateOnboardingEmail(sessRecord, formEmail);
  if (!validated.ok) return validated;
  deviceProfile.markUserOnboarded({
    meshUserId: sessRecord.meshUserId,
    email: validated.email,
  });
  return { ok: true };
}

function deviceStatusPayload() {
  const binding = deviceBinding.getBinding();
  return {
    deviceId: deviceBinding.getDeviceId(),
    deviceSerial: deviceBinding.getDeviceSerial(),
    bound: deviceBinding.isBound(),
    boundUser: binding
      ? { username: binding.username, userId: binding.meshUserId, email: binding.email }
      : null,
    deviceRegistered: deviceProfile.isRegistered(),
    singleUserPerDevice: singleUserPerDevice(),
    offlineLoginEnabled: offlineLoginEnabled(),
    activeSession: session.getActiveSession()
      ? { username: session.getActiveSession().username }
      : null,
  };
}

const SIGNUP_OFFLINE_ERROR =
  'Account creation requires an internet connection to Atomic Center. Please connect and try again.';

async function isAtomicCenterOnline() {
  if (!meshcentralStatus.isStale()) {
    return meshcentralStatus.getReachable();
  }
  try {
    return await meshcentralStatus.refresh();
  } catch {
    return false;
  }
}

async function requireOnlineForSignup(res) {
  if (await isAtomicCenterOnline()) return true;
  res.status(503).json({ error: SIGNUP_OFFLINE_ERROR });
  return false;
}

async function verifyMeshCentralOnStartup() {
  try {
    const online = await meshcentralStatus.refresh();
    if (online) {
      console.log('MeshCentral reachable at', meshcentralUrl);
      return true;
    }
    console.warn('[Startup] MeshCentral health check failed.');
    return false;
  } catch (e) {
    const detail = e.cause?.message || e.message;
    meshcentralStatus.markUnreachable();
    console.warn('[Startup] Atomic Center not reachable — app runs locally (offline login if bound).');
    console.warn('[Startup]', detail);
    if (offlineLoginEnabled() && deviceBinding.isBound()) {
      const b = deviceBinding.getBinding();
      console.warn(`[Startup] Offline login ready for "${b.username}" (${b.meshUserId})`);
    }
    return false;
  }
}

const dashboardDist = path.join(__dirname, 'dashboard', 'dist');

app.use(express.json());
app.use(masterControl.attachMasterContext);
app.use(express.static(path.join(__dirname, 'public')));
app.use('/assets', express.static(path.join(dashboardDist, 'assets')));
app.use('/api/master', masterControl.routes);

app.get('/', (_req, res) => {
  const sess = session.getActiveSession();
  if (!sess) return res.redirect('/login');
  const record = session.getSessionRecord(sess.sessionId);
  return res.redirect(postLoginRedirect(record));
});

app.get('/login', (_req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'login.html'));
});

app.get('/signup', (_req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'signup.html'));
});

app.get('/device-registration', (_req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'device-registration.html'));
});

app.get('/cluster-role', (_req, res) => {
  const sess = session.getActiveSession();
  if (!sess) return res.redirect('/login');
  if (!deviceProfile.isRegistered()) return res.redirect('/device-registration');
  res.sendFile(path.join(__dirname, 'views', 'cluster-role.html'));
});

app.get('/user-role', (_req, res) => {
  const sess = session.getActiveSession();
  if (!sess) return res.redirect('/login');
  if (!deviceProfile.isRegistered()) return res.redirect('/device-registration');
  const record = session.getSessionRecord(sess.sessionId);
  if (record && !session.isClusterRoleConfirmed(record.sessionId)) {
    return res.redirect('/cluster-role');
  }
  if (deviceProfile.getClusterMode() === 'standalone') {
    ensureStandaloneSessionRole(record);
    return res.redirect('/overview');
  }
  res.sendFile(path.join(__dirname, 'views', 'user-role.html'));
});

function requireDashboardSession(_req, res) {
  const sess = session.getActiveSession();
  if (!sess) {
    res.redirect('/login');
    return null;
  }
  const record = session.getSessionRecord(sess.sessionId);
  if (!deviceProfile.isRegistered()) {
    res.redirect('/device-registration');
    return null;
  }
  if (record && !session.isClusterRoleConfirmed(record.sessionId)) {
    res.redirect('/cluster-role');
    return null;
  }
  ensureStandaloneSessionRole(record);
  if (deviceProfile.getClusterMode() !== 'standalone' && record && !session.isUserRoleConfirmed(record.sessionId)) {
    res.redirect('/user-role');
    return null;
  }
  return record || sess;
}

app.get('/overview', (req, res) => {
  if (!requireDashboardSession(req, res)) return;
  res.type('html').send(appLayout.renderPage('overview.html'));
});

app.get('/cameras/:id', (req, res) => {
  if (!requireDashboardSession(req, res)) return;
  const camera = cameraStore.getCamera(req.params.id);
  if (!camera) {
    res.redirect('/overview');
    return;
  }
  res.type('html').send(appLayout.renderPage('camera-live.html'));
});

app.get('/detection/:slug', (req, res) => {
  if (!requireDashboardSession(req, res)) return;
  const tab = detectionConfig.getTab(req.params.slug);
  if (!tab) {
    res.redirect('/overview');
    return;
  }
  const html = appLayout.renderDetectionPage(req.params.slug);
  if (!html) {
    res.redirect('/overview');
    return;
  }
  res.type('html').send(html);
});

app.get('/api/detection/events/:eventId/snapshot', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  const event = detectionStore.getSnapshotEvent(req.params.eventId);
  if (!event) return res.status(404).send('Not found');
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  return res.send(buildSnapshotSvg(event));
});

app.get('/api/detection/:slug', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  const payload = detectionStore.getPayload(req.params.slug);
  if (!payload) return res.status(404).json({ error: 'Detection model not found.' });
  return res.json(payload);
});

app.patch('/api/detection/:slug', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  const payload = detectionStore.updateSettings(req.params.slug, req.body || {});
  if (!payload) return res.status(404).json({ error: 'Detection model not found.' });
  return res.json(payload);
});

app.post('/api/detection/:slug/inference', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  const running = req.body?.action === 'start';
  const payload = detectionStore.setInference(req.params.slug, running);
  if (!payload) return res.status(404).json({ error: 'Detection model not found.' });
  return res.json(payload);
});

app.post('/api/detection/:slug/cameras', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  const result = detectionStore.assignCamera(req.params.slug, req.body?.cameraId);
  if (!result.ok) return res.status(400).json({ error: result.error });
  return res.json(result.payload);
});

app.delete('/api/detection/:slug/cameras/:cameraId', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  const result = detectionStore.unassignCamera(req.params.slug, req.params.cameraId);
  if (!result.ok) return res.status(400).json({ error: result.error });
  return res.json(result.payload);
});

app.get('/api/detection/:slug/export', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  const format = req.query.format === 'csv' ? 'csv' : 'json';
  const exported = detectionStore.exportData(req.params.slug, format);
  if (!exported) return res.status(404).json({ error: 'Detection model not found.' });
  res.setHeader('Content-Type', exported.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
  return res.send(exported.body);
});

app.get('/api/overview', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  return res.json(overviewData.getOverviewPayload(sess));
});

app.get('/api/cameras', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  const cameras = cameraStore.listCameras();
  return res.json({ cameras, stats: cameraStore.cameraStats() });
});

app.get('/api/cameras/:id/live', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  const camera = cameraStore.getCamera(req.params.id);
  if (!camera) return res.status(404).json({ error: 'Camera not found.' });
  return res.json(getLiveViewPayload(camera));
});

app.post('/api/cameras/validate', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  const result = validateCameraConfig(req.body || {});
  return res.json(result);
});

app.post('/api/cameras', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  const body = req.body || {};
  const validation = validateCameraConfig(body);
  if (!validation.success) {
    return res.status(400).json({
      error: validation.error,
      checks: validation.checks,
    });
  }

  const camera = cameraStore.addCamera({
    name: String(body.name || '').trim(),
    type: body.type || 'rtsp',
    rtspUrl: body.rtspUrl || '',
    username: body.username || '',
    ipAddress: body.ipAddress || '',
    port: body.port || '',
    location: body.location || '',
    zoneFloor: body.zoneFloor || '',
    department: body.department || '',
    group: body.group || '',
    resolution: body.resolution || validation.detected?.resolution || '1920x1080',
    fpsLimit: Number(body.fpsLimit) || validation.detected?.fps || 25,
    aiModels: Array.isArray(body.aiModels) ? body.aiModels : [],
    recording: Boolean(body.recording),
    alertRules: Array.isArray(body.alertRules) ? body.alertRules : [],
    validation: validation.detected,
  });

  return res.status(201).json({ camera, stats: cameraStore.cameraStats() });
});

app.delete('/api/cameras/:id', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  const removed = cameraStore.removeCamera(req.params.id);
  if (!removed) return res.status(404).json({ error: 'Camera not found.' });
  return res.json({ ok: true, stats: cameraStore.cameraStats() });
});

app.get('/dashboard', (_req, res) => {
  const sess = session.getActiveSession();
  if (!sess) {
    return res.redirect('/login');
  }
  const record = session.getSessionRecord(sess.sessionId);
  if (deviceProfile.isRegistered() && record) {
    if (!session.isClusterRoleConfirmed(record.sessionId)) {
      return res.redirect('/cluster-role');
    }
    ensureStandaloneSessionRole(record);
    if (deviceProfile.getClusterMode() !== 'standalone' && !session.isUserRoleConfirmed(record.sessionId)) {
      return res.redirect('/user-role');
    }
  }
  res.type('html').send(appLayout.renderPage('dashboard-shell.html'));
});

function resolveSession(req) {
  const sessionId =
    req.body?.sessionId ||
    req.query?.sessionId ||
    req.headers['x-session-id'];
  if (sessionId) {
    const sess = session.getSessionRecord(sessionId);
    if (sess) return sess;
  }
  return session.getSessionRecord(session.getActiveSession()?.sessionId);
}

app.get('/api/session', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) {
    return res.status(401).json({ authenticated: false });
  }
  const profile = deviceProfile.getProfile();
  const onboardingComplete = deviceProfile.isUserOnboarded(sess.meshUserId);
  ensureStandaloneSessionRole(sess);
  const clusterRoleConfirmed = session.isClusterRoleConfirmed(sess.sessionId);
  const userRoleConfirmed = session.isUserRoleConfirmed(sess.sessionId);
  const sessionRoleId = session.getSessionUserRole(sess.sessionId);
  const savedRole = dashboardRbac.getUserRole(sess.meshUserId);
  const activeRoleId = sessionRoleId || savedRole?.id || null;
  masterControl.bootstrapMasterControl({
    meshUserId: sess.meshUserId,
    username: sess.username,
    organizationName: profile?.organizationName,
  });
  res.json({
    authenticated: true,
    username: sess.username,
    userId: sess.meshUserId,
    email: sess.email || null,
    sessionId: sess.sessionId,
    deviceRegistered: deviceProfile.isRegistered(),
    onboardingComplete,
    clusterRoleConfirmed,
    clusterMode: profile?.clusterMode || null,
    userRoleConfirmed,
    userRole: activeRoleId ? dashboardRbac.getRolePayload(activeRoleId) : null,
    redirectTo: postLoginRedirect(sess),
    profile,
    masterControl: {
      enabled: masterControl.isFlagEnabled('master_control', { userId: sess.meshUserId }),
      platform: masterControl.getPlatformState(),
      role: req.masterRole || null,
    },
  });
});

app.get('/api/cluster-role', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  return res.json({
    clusterMode: deviceProfile.getClusterMode(),
    clusterRoleConfirmed: session.isClusterRoleConfirmed(sess.sessionId),
  });
});

app.post('/api/cluster-role', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  if (!deviceProfile.isRegistered()) return res.status(400).json({ error: 'Device must be registered first.' });
  try {
    const mode = deviceProfile.setClusterMode(req.body?.clusterMode);
    session.confirmClusterRole(sess.sessionId);

    if (mode === 'standalone') {
      ensureStandaloneSessionRole(sess);
      return res.json({
        success: true,
        clusterMode: mode,
        redirectTo: '/overview',
        skipUserRole: true,
      });
    }

    return res.json({ success: true, clusterMode: mode, redirectTo: '/user-role' });
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message || 'Failed to save cluster mode.' });
  }
});

app.get('/api/user-role', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  const clusterMode = deviceProfile.getClusterMode();
  if (clusterMode === 'standalone') {
    ensureStandaloneSessionRole(sess);
    return res.json({
      clusterMode,
      skipUserRole: true,
      redirectTo: '/overview',
      roles: [],
      userRole: dashboardRbac.getRolePayload(dashboardRbac.getDefaultRoleIdForClusterMode('standalone')),
      userRoleConfirmed: true,
    });
  }
  const saved = dashboardRbac.getUserRole(sess.meshUserId);
  const roles = dashboardRbac.listRolesForClusterMode(clusterMode);
  const defaultRoleId = dashboardRbac.getDefaultRoleIdForClusterMode(clusterMode);
  const savedRoleId = saved?.id;
  const activeRoleId =
    savedRoleId && roles.some((role) => role.id === savedRoleId) ? savedRoleId : defaultRoleId;
  return res.json({
    clusterMode,
    roles: roles.map((role) => dashboardRbac.getRolePayload(role.id)),
    userRole: dashboardRbac.getRolePayload(activeRoleId),
    userRoleConfirmed: session.isUserRoleConfirmed(sess.sessionId),
  });
});

app.post('/api/user-role', (req, res) => {
  const sess = resolveSession(req);
  if (!sess) return res.status(401).json({ error: 'You must be signed in.' });
  if (!session.isClusterRoleConfirmed(sess.sessionId)) {
    return res.status(400).json({ error: 'Complete master/slave setup first.' });
  }
  const clusterMode = deviceProfile.getClusterMode();
  if (clusterMode === 'standalone') {
    ensureStandaloneSessionRole(sess);
    return res.json({
      success: true,
      userRole: dashboardRbac.getRolePayload(dashboardRbac.getDefaultRoleIdForClusterMode('standalone')),
      redirectTo: '/overview',
    });
  }
  try {
    const roleId = req.body?.roleId;
    if (!dashboardRbac.isRoleAllowedForClusterMode(clusterMode, roleId)) {
      return res.status(400).json({
        error:
          clusterMode === 'master'
            ? 'Master nodes only support Admin and Viewer roles.'
            : 'Invalid role for the current cluster mode.',
      });
    }
    const role = dashboardRbac.setUserRole(sess.meshUserId, roleId);
    session.confirmUserRole(sess.sessionId, role.id);
    return res.json({
      success: true,
      userRole: dashboardRbac.getRolePayload(role.id),
      redirectTo: '/overview',
    });
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message || 'Failed to save user role.' });
  }
});

app.get('/api/master/public-state', (_req, res) => {
  res.json({
    platform: masterControl.getPlatformState(),
    masterControlEnabled: masterControl.isFlagEnabled('master_control'),
  });
});

app.get('/api/device/profile', (_req, res) => {
  const profile = deviceProfile.getProfile();
  res.json({
    registered: deviceProfile.isRegistered(),
    profile,
    deviceId: deviceBinding.getDeviceId(),
    deviceSerial: deviceBinding.getDeviceSerial(),
    meshcentralUrl,
  });
});

app.post('/api/device/register', async (req, res) => {
  const sessRecord = resolveSession(req);
  if (!sessRecord) {
    return res.status(401).json({ error: 'You must be signed in to register this device.' });
  }

  const {
    deviceSerial,
    deviceName,
    deviceType,
    operatingSystem,
    organizationName,
    adminName,
    adminRole,
    email,
    phone,
    country,
    city,
    registerMeshCentral,
    meshGroupName,
    sudoPassword,
  } = req.body;

  const missing = [];
  if (!deviceName) missing.push('Device Name');
  if (!deviceType) missing.push('Device Type');
  if (!operatingSystem) missing.push('Operating System');
  if (!organizationName) missing.push('Organization Name');
  if (!adminName) missing.push('Administrator Name');
  if (!adminRole) missing.push('Role / Designation');
  if (!country) missing.push('Country');
  if (!city) missing.push('City');
  if (registerMeshCentral && !meshGroupName) missing.push('MeshCentral Device Group Name');
  if (registerMeshCentral && canAutoInstall(operatingSystem) && !sudoPassword) {
    missing.push('Device password (sudo)');
  }

  if (missing.length) {
    return res.status(400).json({ error: `Required fields missing: ${missing.join(', ')}.` });
  }

  if (deviceProfile.isUserOnboarded(sessRecord.meshUserId)) {
    return res.json({
      success: true,
      alreadyRegistered: true,
      message: 'You have already completed device registration.',
      profile: deviceProfile.getProfile(),
      redirectTo: '/overview',
    });
  }

  const onboardingCheck = validateOnboardingEmail(sessRecord, email);
  if (!onboardingCheck.ok) {
    return res.status(400).json({ error: onboardingCheck.error });
  }

  const serial = deviceSerial || deviceBinding.getDeviceSerial();
  const profilePayload = {
    deviceId: deviceBinding.getDeviceId(),
    deviceSerial: serial,
    deviceName: String(deviceName).trim(),
    deviceType: String(deviceType).trim(),
    operatingSystem: String(operatingSystem).trim(),
    organizationName: String(organizationName).trim(),
    adminName: String(adminName).trim(),
    adminRole: String(adminRole).trim(),
    email: email ? String(email).trim() : null,
    phone: phone ? String(phone).trim() : null,
    country: String(country).trim(),
    city: String(city).trim(),
    registerMeshCentral: !!registerMeshCentral,
    meshGroupName: meshGroupName ? String(meshGroupName).trim() : null,
    registeredBy: sessRecord.username,
  };

  try {
    const profile = deviceProfile.saveProfile(profilePayload);

    let cloudSave = { ok: false };
    if (await isAtomicCenterOnline()) {
      cloudSave = await saveDeviceProfileToCloud({
        userId: sessRecord.meshUserId,
        username: sessRecord.username,
        profilePayload,
      });
      if (cloudSave.ok) {
        console.log('[API] Device profile saved to AWS database:', cloudSave.deviceRecordId);
      } else {
        console.warn('[API] AWS profile save failed:', cloudSave.error);
      }
    } else {
      cloudSave = { ok: false, error: 'Atomic Center is offline. Profile saved locally only.' };
    }

    const cloudFields = {
      profileStoredOnCloud: cloudSave.ok,
      deviceRecordId: cloudSave.deviceRecordId || null,
      cloudSaveError: cloudSave.ok ? null : cloudSave.error,
    };

    if (!registerMeshCentral) {
      markOnboardingComplete(sessRecord, profilePayload.email);
      return res.json({
        success: true,
        message: cloudSave.ok
          ? 'Device registered and saved to Atomic Center database.'
          : 'Device registered locally. Cloud save failed — see cloudSaveError.',
        profile,
        onboardingComplete: true,
        redirectTo: '/cluster-role',
        ...cloudFields,
      });
    }

    if (!sessRecord.password) {
      return res.status(401).json({
        error:
          'Your details were saved, but the session expired. Sign in again to install the MeshCentral agent.',
        profile,
        ...cloudFields,
      });
    }

    try {
      const result = await runAtomicRegistration({
        username: sessRecord.username,
        atomicPassword: sessRecord.password,
        userId: sessRecord.meshUserId,
        profilePayload,
        operatingSystem,
        sudoPassword,
      });

      session.clearSessionPassword(sessRecord.sessionId);

      markOnboardingComplete(sessRecord, profilePayload.email);

      return res.json({
        success: true,
        partial: result.partial,
        message: result.message,
        profile,
        phases: result.phases,
        meshCentral: {
          ...result.meshCentral,
          profileStoredOnCloud: result.meshCentral?.profileStoredOnCloud || cloudSave.ok,
          deviceRecordId: result.meshCentral?.deviceRecordId || cloudSave.deviceRecordId || null,
          cloudSaveError: result.meshCentral?.cloudSaveError || cloudSave.error || null,
        },
        agentInstall: result.agentInstall,
        onboardingComplete: true,
        redirectTo: '/cluster-role',
        ...cloudFields,
      });
    } catch (e) {
      console.error('[API] Atomic Center registration failed:', e.message);
      if (cloudSave.ok) {
        markOnboardingComplete(sessRecord, profilePayload.email);
      }
      return res.status(cloudSave.ok ? 200 : 503).json({
        success: cloudSave.ok,
        partial: true,
        error: e.message,
        message: cloudSave.ok
          ? 'Profile saved to AWS. MeshCentral agent setup failed — you can retry after signing in again.'
          : e.message,
        profile,
        phases: e.phases || [],
        onboardingComplete: cloudSave.ok,
        redirectTo: cloudSave.ok ? '/cluster-role' : undefined,
        ...cloudFields,
      });
    }
  } catch (e) {
    console.error('[API] POST /api/device/register failed:', e.message);
    return res.status(500).json({ error: 'Failed to save device registration.' });
  }
});

app.get('/api/device/status', (_req, res) => {
  if (meshcentralStatus.isStale()) {
    meshcentralStatus.refresh().catch(() => {});
  }
  res.json({
    ...deviceStatusPayload(),
    meshcentralReachable: meshcentralStatus.getReachable(),
    online: meshcentralStatus.getReachable(),
  });
});

app.post('/api/logout', (req, res) => {
  const sessionId = req.body?.sessionId;
  session.destroySession(sessionId);
  res.json({ success: true });
});

app.get('/api/health', async (_req, res) => {
  const device = deviceStatusPayload();
  try {
    const remote = await checkHealth();
    res.json({
      ok: remote.ok,
      meshcentralUrl,
      meshcentralReachable: true,
      ...device,
      remote: remote.data,
      deviceIp: getLocalIp(),
    });
  } catch (e) {
    console.error('[API] GET /api/health failed:', e.message, e.cause?.message || '');
    const canWorkOffline = offlineLoginEnabled() && deviceBinding.isBound();
    res.status(canWorkOffline ? 200 : 503).json({
      ok: canWorkOffline,
      meshcentralUrl,
      meshcentralReachable: false,
      ...device,
      error: e.message,
      deviceIp: getLocalIp(),
    });
  }
});

app.get('/api/config', async (_req, res) => {
  try {
    const { status, data } = await proxyJson('/api/atomoforge/health', 'GET');
    const online = status === 200 && data.ok === true;
    res.status(status).json({
      emailVerificationEnabled: !!data.emailVerificationEnabled,
      online,
      meshcentralReachable: online,
      meshcentralUrl,
      ...deviceStatusPayload(),
    });
  } catch (e) {
    console.error('[API] GET /api/config failed:', e.message, e.cause?.message || '');
    res.status(503).json({
      emailVerificationEnabled: false,
      online: false,
      meshcentralReachable: false,
      error: e.message,
      ...deviceStatusPayload(),
    });
  }
});

app.post('/api/signup/init', async (req, res) => {
  if (!masterControl.isRegistrationAllowed()) {
    const state = masterControl.getPlatformState();
    return res.status(503).json({
      error: platformBlockReason(state, { kind: 'Registration' }),
      platform: state,
    });
  }
  if (!(await requireOnlineForSignup(res))) return;

  const username = String(req.body.username || '').trim();
  const email = String(req.body.email || '').trim();
  const { password, confirmPassword } = req.body;

  if (!username || !email || !password || !confirmPassword) {
    return res.status(400).json({ error: 'All fields are required.' });
  }

  try {
    const result = await proxyJson('/api/atomoforge/signup/init', 'POST', {
      username,
      email,
      password,
      confirmPassword,
    });

    if (result.status >= 200 && result.status < 300 && result.data.otpId) {
      pendingSignups.set(normalizeUsername(username), {
        username,
        email,
        password,
        otpId: result.data.otpId,
        createdAt: Date.now(),
      });
    }

    return sendProxy(res, result);
  } catch (e) {
    console.error('[API] POST /api/signup/init failed:', e.message, e.cause?.message || '');
    const msg = isNetworkError(e)
      ? 'Signup requires internet to reach Atomic Center and send the verification email.'
      : e.message;
    return res.status(503).json({ error: msg });
  }
});

app.post('/api/signup/resend', async (req, res) => {
  if (!(await requireOnlineForSignup(res))) return;

  const username = String(req.body.username || '').trim();
  const pending = pendingSignups.get(normalizeUsername(username));

  if (!pending || !pending.otpId) {
    return res.status(404).json({ error: 'Signup session expired. Please start again.' });
  }

  try {
    const result = await proxyJson('/api/atomoforge/signup/resend', 'POST', {
      otpId: pending.otpId,
    });
    return sendProxy(res, result);
  } catch (e) {
    console.error('[API] POST /api/signup/resend failed:', e.message, e.cause?.message || '');
    return res.status(503).json({ error: e.message });
  }
});

app.post('/api/signup/verify-2fa', async (req, res) => {
  if (!(await requireOnlineForSignup(res))) return;

  const username = String(req.body.username || '').trim();
  const { token } = req.body;

  if (!username || !token) {
    return res.status(400).json({ error: 'Username and verification code are required.' });
  }

  const pending = pendingSignups.get(normalizeUsername(username));
  if (!pending) {
    return res.status(404).json({ error: 'Signup session expired. Please start again.' });
  }

  try {
    const result = await proxyJson('/api/atomoforge/signup/verify', 'POST', {
      otpId: pending.otpId,
      token,
      username: pending.username,
    });

    if (result.status >= 200 && result.status < 300 && result.data.success) {
      try {
        const bindResult = await completeSignupBind({
          username: pending.username,
          email: pending.email,
          password: pending.password,
          userId: result.data.userId,
        });
        pendingSignups.delete(normalizeUsername(username));
        return sendProxy(res, bindResult);
      } catch (bindErr) {
        console.error('[Auth] Signup bind failed:', bindErr.message);
        return res.status(500).json({ error: 'Account created on server but device binding failed.' });
      }
    }

    return sendProxy(res, result);
  } catch (e) {
    console.error('[API] POST /api/signup/verify-2fa failed:', e.message, e.cause?.message || '');
    return res.status(503).json({ error: e.message });
  }
});

app.post('/api/login', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const { password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required.' });
  }

  if (!masterControl.isLoginAllowed()) {
    const state = masterControl.getPlatformState();
    return res.status(503).json({
      error: platformBlockReason(state, { kind: 'Login' }),
      platform: state,
    });
  }

  try {
    const result = await authLogin(username, password);
    if (result.status >= 200 && result.status < 300 && result.data?.userId) {
      masterControl.bootstrapMasterControl({
        meshUserId: result.data.userId,
        username: result.data.username || username,
        organizationName: deviceProfile.getProfile()?.organizationName,
      });
    }
    return sendProxy(res, result);
  } catch (e) {
    console.error('[API] POST /api/login failed:', e.message, e.cause?.message || '');
    return res.status(503).json({ error: e.message });
  }
});

setInterval(() => {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [key, value] of pendingSignups.entries()) {
    if (value.createdAt < cutoff) {
      pendingSignups.delete(key);
    }
  }
}, 60 * 1000);

async function startServer() {
  const device = deviceStatusPayload();
  console.log('Device ID:', device.deviceId);
  if (device.bound) {
    console.log(`Device bound to: ${device.boundUser.username} (${device.boundUser.userId})`);
  } else {
    console.log('Device not bound yet — first signup/login will bind this device.');
  }

  meshcentralStatus.markUnreachable();

  app.listen(PORT, HOST, () => {
    const ip = getLocalIp();
    console.log(`Atomo Forge listening on ${HOST}:${PORT}`);
    console.log(`  On this device:  http://localhost:${PORT}`);
    console.log(`  On your network: http://${ip}:${PORT}`);
    console.log(`  MeshCentral:     ${meshcentralUrl}`);
    if (offlineLoginEnabled()) {
      console.log(`  Offline login:   ${device.bound ? 'ready' : 'needs one online bind first'}`);
    }
  });

  meshcentralStatus.startBackgroundRefresh();
  verifyMeshCentralOnStartup().catch(() => {});
}

startServer();
