const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const axios = require('axios');
const { findUpcForItem } = require('./upc-finder');
const { validateUpcItem } = require('./upc-validator');
const adminStore = require('./admin-store');
const { MIN_IMAGE_DIMENSION, shouldProbeImageUrl, probeImageDimensions } = require('./image-dimensions');

adminStore.initPersistence();

const app = express();
app.set('trust proxy', true);
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 5e7, // 50 MB buffer to handle large batch payloads
  cors: { origin: '*' }
});

app.use(express.static('public'));
app.use(express.json({ limit: '10mb' }));

function requireAdminAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const sess = adminStore.verifyToken(token);
  if (!sess) {
    return res.status(401).json({ error: 'Unauthorized. Please log in again.' });
  }
  req.adminSession = sess;
  req.adminToken = token;
  next();
}

function rejectIfBlockedIp(req, res, next) {
  const ip = adminStore.getReqIp(req);
  if (adminStore.isIpBlocked(ip)) {
    return res.status(403).json({ error: 'Access temporarily blocked by Admin.' });
  }
  next();
}

// ─── Image / File Proxy (CORS bypass for browser canvas) ─────────────────────
app.get('/api/proxy', rejectIfBlockedIp, async (req, res) => {
  const { url } = req.query;
  if (!url || !/^https?:\/\//i.test(url)) {
    return res.status(400).json({ error: 'Invalid URL' });
  }
  try {
    const response = await axios({
      method: 'GET',
      url,
      responseType: 'stream',
      timeout: 30000,
      maxContentLength: 200 * 1024 * 1024,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Referer': url
      }
    });
    const ct = response.headers['content-type'] || 'application/octet-stream';
    res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Access-Control-Allow-Origin', '*');
    response.data.pipe(res);
  } catch (e) {
    const status = e.response?.status || 500;
    res.status(status).json({ error: e.message, originalStatus: status });
  }
});

// ─── Broken Link Checker Endpoints (using proven checkLink logic) ────────────
app.get('/api/check-link', rejectIfBlockedIp, async (req, res) => {
  const { url } = req.query;
  if (!url || !/^https?:\/\//i.test(url)) {
    return res.json({ ok: false, status: 0, error: 'Invalid URL' });
  }
  try {
    const result = await checkLink(url.trim(), { value: false }, { checkImageRes: true });
    res.json({
      ok: !result.isBroken,
      status: result.statusMessage,
      error: result.isBroken ? result.statusMessage : '',
      width: result.width || 0,
      height: result.height || 0,
      lowRes: Boolean(result.lowRes),
      format: result.format || ''
    });
  } catch (e) {
    res.json({ ok: false, status: 0, error: e.message || 'Check failed' });
  }
});

app.post('/api/check-links-batch', rejectIfBlockedIp, async (req, res) => {
  const { urls } = req.body;
  if (!urls || !Array.isArray(urls)) {
    return res.json({ results: {} });
  }
  const results = {};
  const CONCURRENCY = 6;
  for (let i = 0; i < urls.length; i += CONCURRENCY) {
    const chunk = urls.slice(i, i + CONCURRENCY);
    await Promise.all(chunk.map(async (u) => {
      try {
        const r = await checkLink(u.trim(), { value: false }, { checkImageRes: true });
        results[u] = {
          ok: !r.isBroken,
          status: r.statusMessage,
          error: r.isBroken ? r.statusMessage : '',
          width: r.width || 0,
          height: r.height || 0,
          lowRes: Boolean(r.lowRes),
          format: r.format || ''
        };
      } catch (err) {
        results[u] = { ok: false, status: 0, error: err.message || 'Check failed' };
      }
    }));
  }
  res.json({ results });
});

// ─── UPC Single Item Lookup Endpoint ─────────────────────────────────────────
app.post('/api/upc/lookup-single', rejectIfBlockedIp, async (req, res) => {
  try {
    const { itemNo, productType, description, brand, refLink, visitorId } = req.body;
    if (!itemNo && !description && !brand && !refLink) {
      return res.status(400).json({ error: 'Please provide at least an Item No, Description, Brand, or Ref Link' });
    }
    const result = await findUpcForItem({ itemNo, productType, description, brand, refLink });
    const found = result && (result.statusType === 'verified' || result.statusType === 'found') ? 1 : 0;
    adminStore.trackUpcFind({ visitorId: visitorId || '', ip: adminStore.getReqIp(req), itemsCount: 1, foundCount: found });
    res.json(result);
  } catch (err) {
    adminStore.addError('upc-single', err.message);
    res.status(500).json({ error: err.message || 'Error looking up UPC' });
  }
});

// ─── UPC Single Item Validate Endpoint ───────────────────────────────────────
app.post('/api/upc/validate-single', rejectIfBlockedIp, async (req, res) => {
  try {
    const { upc, itemNo, brand, description, visitorId } = req.body;
    if (!upc) {
      return res.status(400).json({ error: 'Please provide a UPC to validate' });
    }
    const result = await validateUpcItem({ upc, itemNo, brand, description });
    const valid = result && result.status === 'VALID' ? 1 : 0;
    const mismatch = result && result.status === 'MISMATCH' ? 1 : 0;
    adminStore.trackUpcValidate({ visitorId: visitorId || '', ip: adminStore.getReqIp(req), itemsCount: 1, validCount: valid, mismatchCount: mismatch });
    res.json(result);
  } catch (err) {
    adminStore.addError('upc-val-single', err.message);
    res.status(500).json({ error: err.message || 'Error validating UPC' });
  }
});

// ─── Public Config & Client Activity Tracking Endpoints ──────────────────────
app.get('/api/public-config', (req, res) => {
  const ip = adminStore.getReqIp(req);
  res.json({
    ...adminStore.getPublicConfig(),
    blocked: adminStore.isIpBlocked(ip),
  });
});

app.post('/api/track-activity', rejectIfBlockedIp, (req, res) => {
  try {
    const ip = adminStore.getReqIp(req);
    const ua = req.headers['user-agent'] || '';
    const { visitorId = '', tool = '', action = '', fileName = '', sheetsCount = 0, rowCount = 0, itemCount = 0, screen = '', timezone = '' } = req.body || {};

    if (visitorId) {
      adminStore.recordVisitor({ visitorId, ip, ua, screen, timezone });
    }
    if (tool === 'dqc') {
      adminStore.trackDqcEvent({ visitorId, ip, ua, action, fileName, sheetsCount, rowCount });
    } else if (tool === 'downloader') {
      adminStore.trackZipEvent({ visitorId, ip, ua, fileName, itemCount });
    } else if (tool === 'bulk') {
      adminStore.recordVisitor({ visitorId, ip, ua, tool: 'Bulk Link Opener' });
      adminStore.addActivity({ visitorId, ip, tool: 'Bulk Link Opener', summary: `Opened ${itemCount || 0} link(s)` });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(200).json({ ok: false });
  }
});

// ─── Hidden Admin API Endpoints ──────────────────────────────────────────────
app.post('/api/admin/login', (req, res) => {
  const { email, password } = req.body || {};
  const ip = adminStore.getReqIp(req);
  const result = adminStore.verifyLogin(email, password, ip);
  if (!result.ok) {
    return res.status(401).json({ error: result.error });
  }
  res.json({ token: result.token, email: result.email, expiresAt: result.expiresAt });
});

app.post('/api/admin/logout', requireAdminAuth, (req, res) => {
  adminStore.revokeToken(req.adminToken);
  res.json({ ok: true });
});

app.get('/api/admin/overview', requireAdminAuth, (req, res) => {
  res.json(adminStore.getOverview(activePresenceUsers, activeScansCount));
});

app.post('/api/admin/announcement', requireAdminAuth, (req, res) => {
  const { text = '', type = 'info' } = req.body || {};
  const ann = adminStore.setAnnouncement({ text, type });
  io.emit('configUpdate', adminStore.getPublicConfig());
  res.json({ ok: true, announcement: ann });
});

app.post('/api/admin/tool-locks', requireAdminAuth, (req, res) => {
  const { lockedTools = {}, lockMessage } = req.body || {};
  const cfg = adminStore.setToolLocks({ lockedTools, lockMessage });
  io.emit('configUpdate', cfg);
  res.json({ ok: true, publicConfig: cfg });
});

app.post('/api/admin/block-ip', requireAdminAuth, (req, res) => {
  const { ip } = req.body || {};
  const ok = adminStore.blockIp(ip);
  if (!ok) return res.status(400).json({ error: 'Cannot block localhost or invalid IP' });

  // Kick any active sockets from that IP immediately
  for (const [, sock] of io.sockets.sockets) {
    if (adminStore.getSocketIp(sock) === ip) {
      sock.emit('blockedByAdmin', { message: 'Access temporarily blocked by Admin.' });
      sock.disconnect(true);
    }
  }
  res.json({ ok: true, blockedIps: adminStore.getOverview(activePresenceUsers, activeScansCount).blockedIps });
});

app.post('/api/admin/unblock-ip', requireAdminAuth, (req, res) => {
  const { ip } = req.body || {};
  adminStore.unblockIp(ip);
  res.json({ ok: true, blockedIps: adminStore.getOverview(activePresenceUsers, activeScansCount).blockedIps });
});

app.post('/api/admin/clear-logs', requireAdminAuth, (req, res) => {
  adminStore.clearLogs();
  res.json({ ok: true });
});

const CONCURRENCY = 15;
const REQUEST_TIMEOUT = 18000;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// ─── Per-URL link check ──────────────────────────────────────────────────────
async function checkLink(url, cancelled, opts = {}) {
  if (cancelled && cancelled.value) return { url, isBroken: true, statusMessage: 'Cancelled' };

  // Normalize URL: encode unencoded spaces (%20) for valid HTTP requests
  let targetUrl = String(url || '').trim();
  if (targetUrl.includes(' ')) {
    targetUrl = targetUrl.replace(/ /g, '%20');
  }

  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => { timedOut = true; controller.abort(); }, 25000);

  const cancelCheck = setInterval(() => {
    if (cancelled && cancelled.value) controller.abort();
  }, 200);

  async function finalizeWorkingResult(statusMessage, contentType) {
    const resObj = { url, isBroken: false, statusMessage };
    if (opts && opts.checkImageRes && shouldProbeImageUrl(targetUrl, contentType)) {
      const dims = await probeImageDimensions(targetUrl, cancelled);
      if (dims && dims.width > 0 && dims.height > 0) {
        resObj.width = dims.width;
        resObj.height = dims.height;
        resObj.format = dims.format || '';
        resObj.lowRes = dims.width < MIN_IMAGE_DIMENSION || dims.height < MIN_IMAGE_DIMENSION;
      }
    }
    return resObj;
  }

  try {
    // 1. Fast HEAD request first (10s)
    let isWorking = false;
    let statusMessage = '';
    try {
      const headRes = await axios({
        method: 'HEAD',
        url: targetUrl,
        timeout: 10000,
        signal: controller.signal,
        validateStatus: null,
        maxRedirects: 5,
        headers: { 'User-Agent': USER_AGENT },
      });
      if (headRes.status >= 200 && headRes.status < 400) {
        clearTimeout(timeoutId);
        clearInterval(cancelCheck);
        return await finalizeWorkingResult(
          `${headRes.status} ${headRes.statusText || ''}`.trim(),
          headRes.headers['content-type'] || ''
        );
      }
    } catch (headErr) {
      // HEAD timed out, blocked, or failed — fall through to Range GET
    }

    if (cancelled && cancelled.value) {
      clearTimeout(timeoutId);
      clearInterval(cancelCheck);
      return { url, isBroken: true, statusMessage: 'Cancelled' };
    }

    // 2. Stream Range GET (only 10 bytes) — ideal for heavy PDF catalogs & slow servers!
    const getRes = await axios({
      method: 'GET',
      url: targetUrl,
      timeout: 25000,
      signal: controller.signal,
      headers: {
        'Range': 'bytes=0-10',
        'User-Agent': USER_AGENT,
        'Accept': 'application/pdf,*/*'
      },
      responseType: 'stream',
      validateStatus: null,
      maxRedirects: 5,
    });

    clearTimeout(timeoutId);
    clearInterval(cancelCheck);

    isWorking = getRes.status >= 200 && getRes.status < 400;
    statusMessage = `${getRes.status} ${getRes.statusText || ''}`.trim();
    const getContentType = getRes.headers['content-type'] || '';
    if (getRes.data && getRes.data.destroy) getRes.data.destroy();

    if (isWorking) {
      return await finalizeWorkingResult(statusMessage, getContentType);
    }

    return {
      url,
      isBroken: true,
      statusMessage: statusMessage,
    };
  } catch (error) {
    clearTimeout(timeoutId);
    clearInterval(cancelCheck);

    if (cancelled && cancelled.value) return { url, isBroken: true, statusMessage: 'Cancelled' };

    let errorMsg = 'Network error';
    const code = error.code || '';

    if (timedOut || error.name === 'AbortError' || code === 'ECONNABORTED' || error.name === 'CanceledError') {
      errorMsg = 'Timeout (>25s)';
    } else if (code === 'ENOTFOUND') {
      errorMsg = 'DNS not found';
    } else if (code === 'ECONNREFUSED') {
      errorMsg = 'Connection refused';
    } else if (code === 'ECONNRESET') {
      errorMsg = 'Connection reset';
    } else if (code === 'CERT_HAS_EXPIRED' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || error.message?.includes('certificate')) {
      errorMsg = 'SSL certificate error';
    } else if (error.response) {
      errorMsg = `HTTP ${error.response.status}`;
    } else if (error.request) {
      errorMsg = 'No response (server down)';
    } else {
      errorMsg = error.message || 'Unknown error';
    }

    return { url, isBroken: true, statusMessage: errorMsg };
  }
}

// ─── Process all links with concurrency ─────────────────────────────────────
async function processLinks(socket, links, cancelled) {
  const total = links.length;
  let checked = 0;
  let brokenCount = 0;
  let workingCount = 0;
  const brokenLinks = [];
  const startTime = Date.now();

  const queue = [...links];
  let activeWorkers = 0;
  let resolveAll = null;
  const allDone = new Promise(resolve => { resolveAll = resolve; });

  function emitProgress(currentLink) {
    const percent = (checked / total) * 100;
    const elapsed = Date.now() - startTime;
    const avgTime = elapsed / (checked || 1);
    const remaining = (total - checked) * avgTime;

    socket.emit('progress', {
      checked,
      total,
      brokenCount,
      workingCount,
      currentLink: currentLink || 'finalizing',
      percent,
      etaMs: remaining,
      avgTimeMs: avgTime,
    });
  }

  async function worker() {
    while (queue.length > 0 && !cancelled.value) {
      const url = queue.shift();
      emitProgress(url);
      const result = await checkLink(url, cancelled);

      if (cancelled.value) break;

      checked++;
      if (result.isBroken) {
        brokenCount++;
        brokenLinks.push({ url: result.url, status: result.statusMessage });
        socket.emit('brokenLinkFound', { url: result.url, error: result.statusMessage });
      } else {
        workingCount++;
      }
      emitProgress(null);
    }
    activeWorkers--;
    if (activeWorkers === 0 && resolveAll) resolveAll();
  }

  activeWorkers = Math.min(CONCURRENCY, total);
  for (let i = 0; i < activeWorkers; i++) worker();
  await allDone;

  if (cancelled.value) {
    socket.emit('checkCancelled', { checked, brokenCount, workingCount, brokenLinks });
  } else {
    socket.emit('checkComplete', {
      totalLinks: total,
      brokenCount,
      workingCount,
      brokenLinks,
    });
  }
  return { checked, brokenCount, workingCount };
}

// ─── UPC Batch Processor ─────────────────────────────────────────────────────
const UPC_CONCURRENCY = 3;

async function processUpcBatch(socket, items, cancelled) {
  const total = items.length;
  let checked = 0;
  let foundCount = 0;
  let reviewCount = 0;
  let notFoundCount = 0;
  const startTime = Date.now();

  const queue = items.map((it, idx) => ({ ...it, __idx: idx }));
  let activeWorkers = 0;
  let resolveAll = null;
  const allDone = new Promise(resolve => { resolveAll = resolve; });

  function emitProgress(itemLabel) {
    const percent = total > 0 ? (checked / total) * 100 : 0;
    const elapsed = Date.now() - startTime;
    const avgTime = elapsed / (checked || 1);
    const remaining = (total - checked) * avgTime;

    socket.emit('upcProgress', {
      checked,
      total,
      foundCount,
      reviewCount,
      notFoundCount,
      currentItem: itemLabel || 'Processing...',
      percent,
      etaMs: remaining,
      avgTimeMs: avgTime,
    });
  }

  async function worker() {
    while (queue.length > 0 && !cancelled.value) {
      const item = queue.shift();
      const label = item.itemNo || item.description || item.brand || `Item #${item.__idx + 1}`;
      emitProgress(label);

      let result;
      try {
        result = await findUpcForItem(item);
      } catch (err) {
        result = {
          itemNo: item.itemNo || '',
          brand: item.brand || '',
          productType: item.productType || '',
          description: item.description || '',
          refLink: item.refLink || '',
          upc: '',
          status: 'Error',
          statusType: 'not_found',
          confidence: 'None',
          sourceLink: '',
          sourceType: '—',
          sourceName: '—',
          reviewNotes: err.message || 'Lookup failed',
          allSources: [],
          alternatives: [],
        };
      }

      if (cancelled.value) break;

      checked++;
      if (result.statusType === 'verified' || result.statusType === 'found') {
        foundCount++;
      } else if (result.statusType === 'review') {
        reviewCount++;
      } else {
        notFoundCount++;
      }

      socket.emit('upcItemResult', {
        id: item.id !== undefined ? item.id : item.__idx,
        index: item.__idx,
        result,
      });

      emitProgress(null);
    }
    activeWorkers--;
    if (activeWorkers === 0 && resolveAll) resolveAll();
  }

  activeWorkers = Math.min(UPC_CONCURRENCY, total);
  for (let i = 0; i < activeWorkers; i++) worker();
  await allDone;

  if (cancelled.value) {
    socket.emit('upcBatchCancelled', {
      checked,
      total,
      foundCount,
      reviewCount,
      notFoundCount,
    });
  } else {
    socket.emit('upcBatchComplete', {
      total,
      foundCount,
      reviewCount,
      notFoundCount,
    });
  }
  return { checked, foundCount, reviewCount, notFoundCount };
}

// ─── UPC Validation Batch Processor ──────────────────────────────────────────
// Sequential (concurrency=1) to avoid rate-limiting from upcitemdb.com
const UPC_VAL_CONCURRENCY = 1;

async function processUpcValidationBatch(socket, items, cancelled) {
  const total = items.length;
  let checked = 0;
  let validCount = 0;
  let mismatchCount = 0;
  let notFoundCount = 0;
  let invalidCount = 0;
  let rateLimitedCount = 0;
  const startTime = Date.now();

  const queue = items.map((it, idx) => ({ ...it, __idx: idx }));
  let activeWorkers = 0;
  let resolveAll = null;
  const allDone = new Promise(resolve => { resolveAll = resolve; });

  function emitProgress(itemLabel) {
    const percent = total > 0 ? (checked / total) * 100 : 0;
    const elapsed = Date.now() - startTime;
    const avgTime = elapsed / (checked || 1);
    const remaining = (total - checked) * avgTime;

    socket.emit('upcValProgress', {
      checked,
      total,
      validCount,
      mismatchCount,
      notFoundCount,
      invalidCount,
      rateLimitedCount,
      currentItem: itemLabel || 'Validating...',
      percent,
      etaMs: remaining,
      avgTimeMs: avgTime,
    });
  }

  async function worker() {
    while (queue.length > 0 && !cancelled.value) {
      const item = queue.shift();
      const label = item.upc ? `${item.itemNo || 'Item'} (${item.upc})` : (item.itemNo || `Item #${item.__idx + 1}`);
      emitProgress(label);

      let result;
      try {
        result = await validateUpcItem({
          upc: item.upc,
          itemNo: item.itemNo,
          brand: item.brand,
          description: item.description
        });
      } catch (err) {
        result = {
          upc: item.upc || '',
          cleanUpc: '',
          itemNo: item.itemNo || '',
          status: 'LOOKUP_ERROR',
          isValid: false,
          message: err.message || 'Validation error',
          dbTitle: '',
          dbBrand: '',
          dbModel: '',
          url: ''
        };
      }

      if (cancelled.value) break;

      checked++;
      if (result.status === 'VALID') {
        validCount++;
      } else if (result.status === 'MISMATCH') {
        mismatchCount++;
      } else if (result.status === 'NOT_FOUND_IN_DB') {
        notFoundCount++;
      } else if (result.status === 'RATE_LIMITED') {
        rateLimitedCount++;
        invalidCount++;
      } else {
        invalidCount++;
      }

      socket.emit('upcValItemResult', {
        id: item.id !== undefined ? item.id : item.__idx,
        index: item.__idx,
        result,
      });

      emitProgress(null);

      // Polite delay between requests: 1200–1600ms (avoids upcitemdb rate limiting)
      if (queue.length > 0 && !cancelled.value) {
        const delay = 1200 + Math.floor(Math.random() * 400);
        await new Promise(r => setTimeout(r, delay));
      }
    }
    activeWorkers--;
    if (activeWorkers === 0 && resolveAll) resolveAll();
  }

  activeWorkers = Math.min(UPC_VAL_CONCURRENCY, total);
  for (let i = 0; i < activeWorkers; i++) worker();
  await allDone;

  if (cancelled.value) {
    socket.emit('upcValBatchCancelled', {
      checked,
      total,
      validCount,
      mismatchCount,
      notFoundCount,
      invalidCount,
      rateLimitedCount,
    });
  } else {
    socket.emit('upcValBatchComplete', {
      total,
      validCount,
      mismatchCount,
      notFoundCount,
      invalidCount,
      rateLimitedCount,
    });
  }
  return { checked, validCount, mismatchCount, notFoundCount, invalidCount };
}

// ─── Active Live Users Tracking (real unique visitors) ──────────────────────
const activePresenceUsers = new Map(); // visitorId -> Set<socketId>
const socketToVisitor = new Map();     // socketId -> visitorId
let activeScansCount = 0;

function getActiveUserCount() {
  return activePresenceUsers.size;
}

function broadcastActiveUsers() {
  io.emit('activeUsers', { count: getActiveUserCount() });
}

app.get('/api/active-users', (req, res) => {
  res.json({ count: getActiveUserCount() });
});

// ─── Socket connections ──────────────────────────────────────────────────────
io.on('connection', (socket) => {
  const clientIp = adminStore.getSocketIp(socket);
  if (adminStore.isIpBlocked(clientIp)) {
    socket.emit('blockedByAdmin', { message: 'Access temporarily blocked by Admin.' });
    socket.disconnect(true);
    return;
  }

  console.log('Client connected:', socket.id);
  socket.emit('configUpdate', adminStore.getPublicConfig());

  let isScanning = false;
  const cancelled = { value: false };

  let isUpcScanning = false;
  const upcCancelled = { value: false };

  let isUpcValScanning = false;
  const upcValCancelled = { value: false };

  // Presence registration (deduplicates multiple tabs/sockets per browser)
  socket.on('registerPresence', (data) => {
    const rawId = data && typeof data.visitorId === 'string' ? data.visitorId.trim().slice(0, 64) : '';
    const visitorId = rawId || socket.id;
    const ua = (socket.handshake && socket.handshake.headers && socket.handshake.headers['user-agent']) || '';

    // Clean up prior visitor mapping for this socket if re-registering
    const prevVid = socketToVisitor.get(socket.id);
    if (prevVid && prevVid !== visitorId) {
      const prevSet = activePresenceUsers.get(prevVid);
      if (prevSet) {
        prevSet.delete(socket.id);
        if (prevSet.size === 0) activePresenceUsers.delete(prevVid);
      }
    }

    if (!activePresenceUsers.has(visitorId)) {
      activePresenceUsers.set(visitorId, new Set());
    }
    activePresenceUsers.get(visitorId).add(socket.id);
    socketToVisitor.set(socket.id, visitorId);

    adminStore.recordVisitor({
      visitorId,
      ip: clientIp,
      ua,
      screen: data && data.screen ? data.screen : '',
      timezone: data && data.timezone ? data.timezone : '',
    });

    broadcastActiveUsers();
  });

  socket.on('getActiveUsers', () => {
    socket.emit('activeUsers', { count: getActiveUserCount() });
  });

  // Broken Link Checker events
  socket.on('startCheck', async (data) => {
    if (isScanning) return;
    if (adminStore.isIpBlocked(clientIp)) {
      socket.emit('error', { message: 'Access temporarily blocked by Admin.' });
      return;
    }
    const links = data.links;
    if (!links || !links.length) {
      socket.emit('error', { message: 'No links provided' });
      return;
    }
    isScanning = true;
    activeScansCount++;
    cancelled.value = false;
    try {
      const stats = await processLinks(socket, links, cancelled);
      if (stats) {
        adminStore.trackBrokenLinks({
          visitorId: data.visitorId || '',
          ip: clientIp,
          checked: stats.checked,
          broken: stats.brokenCount,
        });
      }
    } catch (err) {
      adminStore.addError('broken-links', err.message);
      socket.emit('error', { message: err.message });
    } finally {
      isScanning = false;
      activeScansCount = Math.max(0, activeScansCount - 1);
    }
  });

  socket.on('stopCheck', () => {
    if (isScanning) {
      cancelled.value = true;
      console.log('Scan stopped by client:', socket.id);
    }
  });

  // UPC Finder events
  socket.on('startUpcBatch', async (data) => {
    if (isUpcScanning) return;
    if (adminStore.isIpBlocked(clientIp)) {
      socket.emit('upcError', { message: 'Access temporarily blocked by Admin.' });
      return;
    }
    const items = data.items;
    if (!items || !items.length) {
      socket.emit('upcError', { message: 'No items provided for UPC lookup' });
      return;
    }
    isUpcScanning = true;
    activeScansCount++;
    upcCancelled.value = false;
    try {
      const stats = await processUpcBatch(socket, items, upcCancelled);
      if (stats) {
        adminStore.trackUpcFind({
          visitorId: data.visitorId || '',
          ip: clientIp,
          itemsCount: stats.checked,
          foundCount: stats.foundCount,
          fileName: data.fileName || '',
        });
      }
    } catch (err) {
      adminStore.addError('upc-finder', err.message);
      socket.emit('upcError', { message: err.message });
    } finally {
      isUpcScanning = false;
      activeScansCount = Math.max(0, activeScansCount - 1);
    }
  });

  socket.on('stopUpcBatch', () => {
    if (isUpcScanning) {
      upcCancelled.value = true;
      console.log('UPC scan stopped by client:', socket.id);
    }
  });

  // UPC Validation events
  socket.on('startUpcValBatch', async (data) => {
    if (isUpcValScanning) return;
    if (adminStore.isIpBlocked(clientIp)) {
      socket.emit('upcValError', { message: 'Access temporarily blocked by Admin.' });
      return;
    }
    const items = data.items;
    if (!items || !items.length) {
      socket.emit('upcValError', { message: 'No items provided for UPC validation' });
      return;
    }
    isUpcValScanning = true;
    activeScansCount++;
    upcValCancelled.value = false;
    try {
      const stats = await processUpcValidationBatch(socket, items, upcValCancelled);
      if (stats) {
        adminStore.trackUpcValidate({
          visitorId: data.visitorId || '',
          ip: clientIp,
          itemsCount: stats.checked,
          validCount: stats.validCount,
          mismatchCount: stats.mismatchCount,
          fileName: data.fileName || '',
        });
      }
    } catch (err) {
      adminStore.addError('upc-validator', err.message);
      socket.emit('upcValError', { message: err.message });
    } finally {
      isUpcValScanning = false;
      activeScansCount = Math.max(0, activeScansCount - 1);
    }
  });

  socket.on('stopUpcValBatch', () => {
    if (isUpcValScanning) {
      upcValCancelled.value = true;
      console.log('UPC validation stopped by client:', socket.id);
    }
  });

  socket.on('disconnect', () => {
    cancelled.value = true;
    upcCancelled.value = true;
    upcValCancelled.value = true;

    const vid = socketToVisitor.get(socket.id);
    if (vid) {
      socketToVisitor.delete(socket.id);
      const set = activePresenceUsers.get(vid);
      if (set) {
        set.delete(socket.id);
        if (set.size === 0) activePresenceUsers.delete(vid);
      }
      broadcastActiveUsers();
    }
    console.log('Client disconnected:', socket.id);
  });
});

// ─── Start server ────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;

if (!process.env.VERCEL) {
  server.listen(PORT, () => {
    console.log(`\n  🚀 BlazeTools running at http://localhost:${PORT}\n`);
  });
}

module.exports = app;