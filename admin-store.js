const crypto = require('crypto');
const axios = require('axios');

const ADMIN_EMAIL = (process.env.ADMIN_USER || 'Kumarverma2002@gmail.com').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Komal@RAJ123';
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const REDIS_KEY = 'blazetools:admin_state_v1';

const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

// In-memory store (pruned to last 24h; optionally synced to Upstash Redis)
const state = {
  visitors: {}, // visitorId -> { visitorId, ip, city, region, country, isp, browser, os, screen, timezone, firstSeen, lastSeen, visitCount, toolsUsed: [] }
  stats: {
    dqcUploads: 0,
    dqcFilesProcessed: 0,
    dqcRowsChecked: 0,
    upcFoundItems: 0,
    upcValidatedItems: 0,
    brokenLinkScans: 0,
    brokenLinksChecked: 0,
    brokenLinksFound: 0,
    zipDownloads: 0,
    zipFilesDownloaded: 0,
  },
  fileLogs: [],       // { id, timestamp, tool, action, fileName, sheetsCount, rowCount, ip, location, browser, os, visitorId }
  activityLogs: [],   // { id, timestamp, tool, summary, ip, location, visitorId }
  recentErrors: [],   // { timestamp, source, message }
  blockedIps: [],     // array of IP strings
  announcement: { text: '', type: 'info', updatedAt: null },
  lockedTools: { bulk: false, broken: false, space: false, downloader: false, upc: false },
  lockMessage: 'This tool is temporarily paused by Admin for maintenance.',
};

const adminSessions = new Map(); // token -> { email, createdAt, expiresAt }
const loginFailures = new Map(); // ip -> { count, resetAt }
const ipGeoCache = new Map();    // ip -> { city, region, country, isp, fetchedAt }
const pendingGeo = new Map();    // ip -> Promise

let saveTimer = null;
let persistenceReady = false;

function isUpstashConfigured() {
  return Boolean(UPSTASH_URL && UPSTASH_TOKEN);
}

async function initPersistence() {
  if (!isUpstashConfigured()) return;
  try {
    const res = await axios.get(`${UPSTASH_URL}/get/${encodeURIComponent(REDIS_KEY)}`, {
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
      timeout: 5000,
    });
    if (res.data && res.data.result) {
      const parsed = JSON.parse(res.data.result);
      if (parsed && typeof parsed === 'object') {
        if (parsed.visitors) state.visitors = parsed.visitors;
        if (parsed.stats) state.stats = { ...state.stats, ...parsed.stats };
        if (Array.isArray(parsed.fileLogs)) state.fileLogs = parsed.fileLogs;
        if (Array.isArray(parsed.activityLogs)) state.activityLogs = parsed.activityLogs;
        if (Array.isArray(parsed.recentErrors)) state.recentErrors = parsed.recentErrors;
        if (Array.isArray(parsed.blockedIps)) state.blockedIps = parsed.blockedIps;
        if (parsed.announcement) state.announcement = parsed.announcement;
        if (parsed.lockedTools) state.lockedTools = { ...state.lockedTools, ...parsed.lockedTools };
        if (parsed.lockMessage) state.lockMessage = parsed.lockMessage;
        pruneOldData();
      }
    }
    persistenceReady = true;
    console.log('[admin-store] Loaded persistent state from Upstash Redis');
  } catch (err) {
    console.warn('[admin-store] Upstash load skipped/failed:', err.message);
  }
}

function scheduleSave() {
  if (!isUpstashConfigured()) return;
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    try {
      pruneOldData();
      await axios.post(
        `${UPSTASH_URL}/set/${encodeURIComponent(REDIS_KEY)}`,
        JSON.stringify(state),
        {
          headers: {
            Authorization: `Bearer ${UPSTASH_TOKEN}`,
            'Content-Type': 'application/json',
          },
          timeout: 5000,
        }
      );
      persistenceReady = true;
    } catch (err) {
      console.warn('[admin-store] Upstash save failed:', err.message);
    }
  }, 3000);
}

function pruneOldData() {
  const cutoff = Date.now() - DAY_MS;

  for (const [vid, rec] of Object.entries(state.visitors)) {
    if (!rec || rec.lastSeen < cutoff) delete state.visitors[vid];
  }
  state.fileLogs = state.fileLogs.filter(x => x && x.timestamp >= cutoff).slice(0, 250);
  state.activityLogs = state.activityLogs.filter(x => x && x.timestamp >= cutoff).slice(0, 300);
  state.recentErrors = state.recentErrors.filter(x => x && x.timestamp >= cutoff).slice(0, 100);
}

function normalizeIp(raw) {
  if (!raw) return 'unknown';
  let ip = String(raw).split(',')[0].trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip || 'unknown';
}

function getReqIp(req) {
  const xff = req.headers && req.headers['x-forwarded-for'];
  const xri = req.headers && req.headers['x-real-ip'];
  return normalizeIp(xff || xri || req.ip || (req.socket && req.socket.remoteAddress));
}

function getSocketIp(socket) {
  const h = socket && socket.handshake && socket.handshake.headers;
  const xff = h && h['x-forwarded-for'];
  const xri = h && h['x-real-ip'];
  return normalizeIp(xff || xri || (socket && socket.handshake && socket.handshake.address));
}

function isPrivateIp(ip) {
  if (!ip || ip === 'unknown' || ip === '::1' || ip === '127.0.0.1') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('fc') || ip.startsWith('fd')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  return false;
}

function parseUserAgent(uaRaw) {
  const ua = String(uaRaw || '');
  let browser = 'Unknown';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\//i.test(ua) || /Opera/i.test(ua)) browser = 'Opera';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) browser = 'Safari';

  const verMatch = ua.match(/(?:Edg|OPR|Chrome|Firefox|Version)\/(\d+)/i);
  if (browser !== 'Unknown' && verMatch) browser = `${browser} ${verMatch[1]}`;

  let os = 'Unknown';
  if (/Windows NT 10\.0/i.test(ua)) os = 'Windows 10/11';
  else if (/Windows NT/i.test(ua)) os = 'Windows';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Mac OS X/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  return { browser, os };
}

async function lookupIpGeo(ip) {
  if (!ip || ip === 'unknown') return { city: '', region: '', country: '', isp: '' };
  if (isPrivateIp(ip)) return { city: 'Localhost', region: '', country: 'Local', isp: 'Local Network' };

  const cached = ipGeoCache.get(ip);
  if (cached && (Date.now() - cached.fetchedAt) < DAY_MS) {
    return cached;
  }

  if (pendingGeo.has(ip)) return pendingGeo.get(ip);

  const prom = (async () => {
    let geo = { city: '', region: '', country: '', isp: '', fetchedAt: Date.now() };
    try {
      const r = await axios.get(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,regionName,city,isp`, {
        timeout: 3000,
      });
      if (r.data && r.data.status === 'success') {
        geo = {
          city: r.data.city || '',
          region: r.data.regionName || '',
          country: r.data.country || '',
          isp: r.data.isp || '',
          fetchedAt: Date.now(),
        };
      } else {
        throw new Error('ip-api non-success');
      }
    } catch (_) {
      try {
        const r2 = await axios.get(`https://ipwho.is/${encodeURIComponent(ip)}`, { timeout: 3000 });
        if (r2.data && r2.data.success !== false) {
          geo = {
            city: r2.data.city || '',
            region: r2.data.region || '',
            country: r2.data.country || '',
            isp: (r2.data.connection && r2.data.connection.isp) || '',
            fetchedAt: Date.now(),
          };
        }
      } catch (__) { /* ignore geo failures gracefully */ }
    }
    if (ipGeoCache.size > 1000) {
      const firstKey = ipGeoCache.keys().next().value;
      ipGeoCache.delete(firstKey);
    }
    ipGeoCache.set(ip, geo);
    pendingGeo.delete(ip);
    return geo;
  })();

  pendingGeo.set(ip, prom);
  return prom;
}

function formatLocation(rec) {
  if (!rec) return 'Unknown';
  const parts = [rec.city, rec.region, rec.country].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Unknown';
}

function recordVisitor({ visitorId, ip, ua, screen = '', timezone = '', tool = '' }) {
  if (!visitorId) return null;
  const now = Date.now();
  const { browser, os } = parseUserAgent(ua);
  const existing = state.visitors[visitorId];
  const isNewSession = !existing || (now - existing.lastSeen > 30 * 60 * 1000);

  const rec = existing || {
    visitorId,
    ip,
    city: '',
    region: '',
    country: '',
    isp: '',
    browser,
    os,
    screen,
    timezone,
    firstSeen: now,
    lastSeen: now,
    visitCount: 0,
    toolsUsed: [],
  };

  rec.ip = ip || rec.ip;
  if (browser !== 'Unknown') rec.browser = browser;
  if (os !== 'Unknown') rec.os = os;
  if (screen) rec.screen = String(screen).slice(0, 32);
  if (timezone) rec.timezone = String(timezone).slice(0, 64);
  rec.lastSeen = now;
  if (isNewSession) rec.visitCount = (rec.visitCount || 0) + 1;
  if (tool && !rec.toolsUsed.includes(tool)) {
    rec.toolsUsed.push(tool);
  }
  state.visitors[visitorId] = rec;

  // Populate geo asynchronously without blocking request
  if (ip && (!rec.city && !rec.country)) {
    lookupIpGeo(ip).then(geo => {
      if (geo && (geo.city || geo.country)) {
        rec.city = geo.city;
        rec.region = geo.region;
        rec.country = geo.country;
        rec.isp = geo.isp;
        scheduleSave();
      }
    }).catch(() => {});
  }

  scheduleSave();
  return rec;
}

function addFileLog({ visitorId = '', ip = '', ua = '', tool = 'dqc', action = 'process', fileName = '', sheetsCount = 0, rowCount = 0 }) {
  if (!fileName) return;
  const rec = visitorId ? state.visitors[visitorId] : null;
  const parsed = parseUserAgent(ua);
  const geo = ipGeoCache.get(ip) || rec;
  state.fileLogs.unshift({
    id: crypto.randomBytes(6).toString('hex'),
    timestamp: Date.now(),
    tool: String(tool).slice(0, 30),
    action: String(action).slice(0, 30),
    fileName: String(fileName).slice(0, 180),
    sheetsCount: Number(sheetsCount) || 0,
    rowCount: Number(rowCount) || 0,
    ip: ip || (rec && rec.ip) || 'unknown',
    location: formatLocation(geo),
    browser: (rec && rec.browser) || parsed.browser,
    os: (rec && rec.os) || parsed.os,
    visitorId: String(visitorId || '').slice(0, 64),
  });
  if (state.fileLogs.length > 250) state.fileLogs.length = 250;
  scheduleSave();
}

function addActivity({ visitorId = '', ip = '', tool = '', summary = '' }) {
  const rec = visitorId ? state.visitors[visitorId] : null;
  const geo = ipGeoCache.get(ip) || rec;
  state.activityLogs.unshift({
    id: crypto.randomBytes(6).toString('hex'),
    timestamp: Date.now(),
    tool: String(tool).slice(0, 32),
    summary: String(summary).slice(0, 220),
    ip: ip || (rec && rec.ip) || 'unknown',
    location: formatLocation(geo),
    visitorId: String(visitorId || '').slice(0, 64),
  });
  if (state.activityLogs.length > 300) state.activityLogs.length = 300;
  scheduleSave();
}

function addError(source, message) {
  state.recentErrors.unshift({
    timestamp: Date.now(),
    source: String(source || 'server').slice(0, 40),
    message: String(message || 'Unknown error').slice(0, 240),
  });
  if (state.recentErrors.length > 100) state.recentErrors.length = 100;
  scheduleSave();
}

function trackDqcEvent({ visitorId, ip, ua, action, fileName, sheetsCount, rowCount }) {
  recordVisitor({ visitorId, ip, ua, tool: 'Data Quality Check' });
  if (action === 'upload') {
    state.stats.dqcUploads++;
    addFileLog({ visitorId, ip, ua, tool: 'Data Quality Check', action: 'Loaded', fileName, sheetsCount, rowCount });
    addActivity({ visitorId, ip, tool: 'DQC', summary: `Loaded "${fileName}" (${sheetsCount} sheets)` });
  } else {
    state.stats.dqcFilesProcessed++;
    state.stats.dqcRowsChecked += Number(rowCount) || 0;
    addFileLog({ visitorId, ip, ua, tool: 'Data Quality Check', action: 'Processed', fileName, sheetsCount, rowCount });
    addActivity({ visitorId, ip, tool: 'DQC', summary: `Processed "${fileName}" — ${rowCount} rows` });
  }
}

function trackZipEvent({ visitorId, ip, ua, fileName, itemCount }) {
  recordVisitor({ visitorId, ip, ua, tool: 'Bulk Downloader' });
  state.stats.zipDownloads++;
  state.stats.zipFilesDownloaded += Number(itemCount) || 0;
  if (fileName) {
    addFileLog({ visitorId, ip, ua, tool: 'Bulk Downloader', action: 'ZIP Created', fileName, sheetsCount: 0, rowCount: itemCount });
  }
  addActivity({ visitorId, ip, tool: 'Bulk Downloader', summary: `Downloaded ZIP (${itemCount || 0} files)` });
}

function trackUpcFind({ visitorId, ip, itemsCount = 0, foundCount = 0, fileName = '' }) {
  if (visitorId) recordVisitor({ visitorId, ip, tool: 'UPC Finder' });
  state.stats.upcFoundItems += Number(itemsCount) || 0;
  if (fileName) {
    addFileLog({ visitorId, ip, tool: 'UPC Finder', action: 'Batch Scan', fileName, sheetsCount: 0, rowCount: itemsCount });
  }
  if (itemsCount > 0) {
    addActivity({ visitorId, ip, tool: 'UPC Finder', summary: `Checked ${itemsCount} items (${foundCount} found)` });
  }
}

function trackUpcValidate({ visitorId, ip, itemsCount = 0, validCount = 0, mismatchCount = 0, fileName = '' }) {
  if (visitorId) recordVisitor({ visitorId, ip, tool: 'UPC Validator' });
  state.stats.upcValidatedItems += Number(itemsCount) || 0;
  if (fileName) {
    addFileLog({ visitorId, ip, tool: 'UPC Validator', action: 'Batch Validate', fileName, sheetsCount: 0, rowCount: itemsCount });
  }
  if (itemsCount > 0) {
    addActivity({ visitorId, ip, tool: 'UPC Validator', summary: `Validated ${itemsCount} UPCs (${validCount} valid, ${mismatchCount} mismatch)` });
  }
}

function trackBrokenLinks({ visitorId, ip, checked = 0, broken = 0 }) {
  if (visitorId) recordVisitor({ visitorId, ip, tool: 'Broken Link Checker' });
  state.stats.brokenLinkScans++;
  state.stats.brokenLinksChecked += Number(checked) || 0;
  state.stats.brokenLinksFound += Number(broken) || 0;
  if (checked > 0) {
    addActivity({ visitorId, ip, tool: 'Broken Link Checker', summary: `Scanned ${checked} links (${broken} broken)` });
  }
}

function isIpBlocked(ip) {
  return Boolean(ip && state.blockedIps.includes(ip));
}

function blockIp(ip) {
  const clean = normalizeIp(ip);
  if (!clean || clean === 'unknown' || isPrivateIp(clean)) return false;
  if (!state.blockedIps.includes(clean)) {
    state.blockedIps.push(clean);
    scheduleSave();
  }
  return true;
}

function unblockIp(ip) {
  const clean = normalizeIp(ip);
  state.blockedIps = state.blockedIps.filter(x => x !== clean);
  scheduleSave();
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyLogin(email, password, ip) {
  const now = Date.now();
  const failRec = loginFailures.get(ip);
  if (failRec && failRec.resetAt > now && failRec.count >= 10) {
    return { ok: false, error: 'Too many failed attempts. Please wait 15 minutes.' };
  }

  const emailNorm = String(email || '').trim().toLowerCase();
  const okEmail = safeEqual(emailNorm, ADMIN_EMAIL);
  const okPass = safeEqual(String(password || ''), ADMIN_PASSWORD);

  if (!okEmail || !okPass) {
    const next = failRec && failRec.resetAt > now
      ? { count: failRec.count + 1, resetAt: failRec.resetAt }
      : { count: 1, resetAt: now + 15 * 60 * 1000 };
    loginFailures.set(ip, next);
    return { ok: false, error: 'Invalid email or password.' };
  }

  loginFailures.delete(ip);
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = now + SESSION_TTL_MS;
  adminSessions.set(token, { email: ADMIN_EMAIL, createdAt: now, expiresAt });
  return { ok: true, token, email: ADMIN_EMAIL, expiresAt };
}

function verifyToken(token) {
  if (!token) return null;
  const sess = adminSessions.get(token);
  if (!sess) return null;
  if (Date.now() > sess.expiresAt) {
    adminSessions.delete(token);
    return null;
  }
  return sess;
}

function revokeToken(token) {
  if (token) adminSessions.delete(token);
}

function getPublicConfig() {
  return {
    announcement: state.announcement,
    lockedTools: state.lockedTools,
    lockMessage: state.lockMessage,
  };
}

function setAnnouncement({ text = '', type = 'info' }) {
  const allowed = ['info', 'warn', 'alert'];
  state.announcement = {
    text: String(text || '').trim().slice(0, 300),
    type: allowed.includes(type) ? type : 'info',
    updatedAt: Date.now(),
  };
  scheduleSave();
  return state.announcement;
}

function setToolLocks({ lockedTools = {}, lockMessage }) {
  const keys = ['bulk', 'broken', 'space', 'downloader', 'upc'];
  for (const k of keys) {
    if (typeof lockedTools[k] === 'boolean') {
      state.lockedTools[k] = lockedTools[k];
    }
  }
  if (typeof lockMessage === 'string' && lockMessage.trim()) {
    state.lockMessage = lockMessage.trim().slice(0, 200);
  }
  scheduleSave();
  return getPublicConfig();
}

function clearLogs() {
  state.fileLogs = [];
  state.activityLogs = [];
  state.recentErrors = [];
  state.stats = {
    dqcUploads: 0,
    dqcFilesProcessed: 0,
    dqcRowsChecked: 0,
    upcFoundItems: 0,
    upcValidatedItems: 0,
    brokenLinkScans: 0,
    brokenLinksChecked: 0,
    brokenLinksFound: 0,
    zipDownloads: 0,
    zipFilesDownloaded: 0,
  };
  scheduleSave();
}

function getOverview(activePresenceUsers, activeScansCount) {
  pruneOldData();
  const mem = process.memoryUsage();
  const visitors = Object.values(state.visitors)
    .map(v => {
      const sockSet = activePresenceUsers.get(v.visitorId);
      const liveTabs = sockSet ? sockSet.size : 0;
      return {
        ...v,
        location: formatLocation(v),
        isOnline: liveTabs > 0,
        liveTabs,
      };
    })
    .sort((a, b) => {
      if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
      return b.lastSeen - a.lastSeen;
    });

  return {
    liveCount: activePresenceUsers.size,
    visitors24hCount: visitors.length,
    visitors,
    stats: state.stats,
    fileLogs: state.fileLogs,
    activityLogs: state.activityLogs,
    recentErrors: state.recentErrors,
    blockedIps: state.blockedIps,
    publicConfig: getPublicConfig(),
    health: {
      uptimeSec: Math.floor(process.uptime()),
      memoryRssMb: Math.round(mem.rss / 1024 / 1024),
      memoryHeapMb: Math.round(mem.heapUsed / 1024 / 1024),
      activeScans: activeScansCount || 0,
      persistence: isUpstashConfigured()
        ? (persistenceReady ? 'Upstash Redis (Persistent)' : 'Upstash Configured')
        : 'In-Memory (24h until restart)',
    },
  };
}

module.exports = {
  initPersistence,
  getReqIp,
  getSocketIp,
  recordVisitor,
  trackDqcEvent,
  trackZipEvent,
  trackUpcFind,
  trackUpcValidate,
  trackBrokenLinks,
  addActivity,
  addError,
  isIpBlocked,
  blockIp,
  unblockIp,
  verifyLogin,
  verifyToken,
  revokeToken,
  getPublicConfig,
  setAnnouncement,
  setToolLocks,
  clearLogs,
  getOverview,
};
