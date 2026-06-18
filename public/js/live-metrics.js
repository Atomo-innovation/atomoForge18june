(function () {
  const ICONS = {
    cpu: '<svg class="ov-metric-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 2v2M15 2v2M9 20v2M15 20v2M2 9h2M2 15h2M20 9h2M20 15h2"/></svg>',
    brain: '<svg class="ov-metric-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/></svg>',
    temp: '<svg class="ov-metric-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 14.76V3.5a2.5 2.5 0 0 0-5 0v11.26a4.5 4.5 0 1 0 5 0z"/></svg>',
    net: '<svg class="ov-metric-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m7 7 10 10M17 7v10H7"/></svg>',
    ram: '<svg class="ov-metric-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 19v-3M10 19v-3M14 19v-3M18 19v-3M8 11V9M16 11V9M6 7h12v4H6z"/></svg>',
    disk: '<svg class="ov-metric-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/></svg>',
  };

  let basePayload = null;

  function sessionUrl(path) {
    const sid = sessionStorage.getItem('atomoSessionId');
    return sid ? `${path}?sessionId=${encodeURIComponent(sid)}` : path;
  }

  function jitter(value, range = 3, min = 0, max = 100) {
    const delta = Math.random() * range * 2 - range;
    return Math.max(min, Math.min(max, Math.round((value + delta) * 10) / 10));
  }

  function navPctClass(pct) {
    if (pct > 80) return 'accent';
    if (pct > 60) return 'warn';
    return '';
  }

  function tempClass(temp) {
    if (temp > 75) return 'hot';
    if (temp > 60) return 'warn';
    return '';
  }

  function generateMetrics() {
    const b = basePayload || {};
    const ramUsed = jitter(b.resources?.ramUsedGb ?? 3.2, 0.2, 1, 7.5);
    const ramTotal = b.resources?.ramTotalGb ?? 8;
    const storageUsed = b.resources?.storageUsedGb ?? 128;
    const storageTotal = b.resources?.storageTotalGb ?? 256;

    return {
      cpu: jitter(b.resources?.cpuPercent ?? 34, 3, 5, 99),
      npu: jitter(b.resources?.npuPercent ?? 67, 3, 5, 99),
      temp: jitter(b.health?.temperatureC ?? 52, 2, 40, 90),
      download: jitter(b.network?.downloadMbps ?? 124.6, 3, 10, 200),
      ramPct: Math.round((ramUsed / ramTotal) * 100),
      storagePct: Math.round((storageUsed / storageTotal) * 100),
    };
  }

  function render(d) {
    const strip = document.getElementById('liveMetricsStrip');
    if (!strip) return;

    const items = [
      { icon: ICONS.cpu, label: 'CPU', value: `${Math.round(d.cpu)}%`, cls: navPctClass(d.cpu) },
      { icon: ICONS.brain, label: 'NPU', value: `${Math.round(d.npu)}%`, cls: navPctClass(d.npu) },
      { icon: ICONS.ram, label: 'RAM', value: `${Math.round(d.ramPct)}%`, cls: navPctClass(d.ramPct) },
      { icon: ICONS.disk, label: 'STO', value: `${Math.round(d.storagePct)}%`, cls: navPctClass(d.storagePct) },
      { icon: ICONS.temp, label: 'TEMP', value: `${Math.round(d.temp)}°C`, cls: tempClass(d.temp) },
      { icon: ICONS.net, label: 'NET ↓', value: `${d.download.toFixed(1)} Mbps`, cls: '' },
    ];

    strip.innerHTML = items
      .map(
        (m) => `
    <div class="ov-metric-item">
      ${m.icon}
      <span class="ov-metric-label">${m.label}</span>
      <span class="ov-metric-value ${m.cls}">${m.value}</span>
    </div>`
      )
      .join('');
  }

  async function init() {
    const strip = document.getElementById('liveMetricsStrip');
    if (!strip || document.getElementById('donutGrid')) return;

    try {
      const res = await fetch(sessionUrl('/api/overview'));
      if (res.ok) basePayload = await res.json();
    } catch {
      /* ignore */
    }

    render(generateMetrics());
    setInterval(() => render(generateMetrics()), 2000);
  }

  window.LiveMetrics = { init, render };
})();
