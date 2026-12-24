const axios = require('axios');

const MIN_IMAGE_DIMENSION = 256;
const MAX_PROBE_BYTES = 512 * 1024; // 512 KB cap — SOF/IHDR is almost always in first few KB
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const RASTER_IMG_EXT_RE = /\.(jpe?g|png|gif|webp|bmp|avif)(\?.*|#.*)?$/i;
const NON_IMAGE_EXT_RE = /\.(pdf|html?|php|asp|aspx|jsp|svg|mp4|webm|zip|xlsx?|csv|docx?|txt)(\?.*|#.*)?$/i;

/**
 * Parse width & height from the initial bytes of PNG, GIF, BMP, WebP, JPEG, or AVIF.
 * Returns { width, height, format } or null if more bytes are needed / unrecognized.
 */
function parseImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null;

  // 1. PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height, format: 'PNG' };
    return null;
  }

  // 2. GIF: GIF87a / GIF89a
  if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    const hdr = buf.toString('ascii', 0, 6);
    if (hdr === 'GIF87a' || hdr === 'GIF89a') {
      const width = buf.readUInt16LE(6);
      const height = buf.readUInt16LE(8);
      if (width > 0 && height > 0) return { width, height, format: 'GIF' };
    }
    return null;
  }

  // 3. BMP: "BM"
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const dibSize = buf.readUInt32LE(14);
    if (dibSize === 12 && buf.length >= 22) {
      const width = buf.readUInt16LE(18);
      const height = buf.readUInt16LE(20);
      if (width > 0 && height > 0) return { width, height, format: 'BMP' };
    } else if (buf.length >= 26) {
      const width = Math.abs(buf.readInt32LE(18));
      const height = Math.abs(buf.readInt32LE(22));
      if (width > 0 && height > 0) return { width, height, format: 'BMP' };
    }
    return null;
  }

  // 4. WebP: RIFF....WEBP
  if (
    buf.length >= 30 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height, format: 'WebP' };
    } else if (chunk === 'VP8L' && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height, format: 'WebP' };
    } else if (chunk === 'VP8X') {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      if (width > 0 && height > 0) return { width, height, format: 'WebP' };
    }
    return null;
  }

  // 5. JPEG: FF D8 ... SOF marker (C0-C3, C5-C7, C9-CB, CD-CF)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i < buf.length) {
      while (i < buf.length && buf[i] !== 0xff) i++;
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;

      const marker = buf[i++];
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS

      if (i + 1 >= buf.length) break;
      const segLen = buf.readUInt16BE(i);
      if (segLen < 2) break;

      const isSOF =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);

      if (isSOF) {
        if (i + 7 > buf.length) break; // wait for more bytes
        const height = buf.readUInt16BE(i + 3);
        const width = buf.readUInt16BE(i + 5);
        if (width > 0 && height > 0) return { width, height, format: 'JPEG' };
        return null;
      }

      i += segLen;
      if (i > buf.length) break;
    }
    return null;
  }

  // 6. AVIF / HEIC (ISOBMFF 'ftyp' + 'ispe' box)
  if (buf.length >= 24 && buf.toString('ascii', 4, 8) === 'ftyp') {
    const ispeIdx = buf.indexOf('ispe', 8, 'ascii');
    if (ispeIdx >= 4 && ispeIdx + 16 <= buf.length) {
      const boxSize = buf.readUInt32BE(ispeIdx - 4);
      if (boxSize >= 20) {
        const width = buf.readUInt32BE(ispeIdx + 8);
        const height = buf.readUInt32BE(ispeIdx + 12);
        if (width > 0 && height > 0 && width < 50000 && height < 50000) {
          return { width, height, format: 'AVIF' };
        }
      }
    }
  }

  return null;
}

function shouldProbeImageUrl(url, contentType) {
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
  if (ct) {
    if (ct === 'image/svg+xml') return false;
    if (ct.startsWith('image/')) return true;
    // Explicitly skip HTML/JSON/PDF/text documents
    if (
      ct.startsWith('text/') ||
      ct === 'application/pdf' ||
      ct.includes('json') ||
      ct.includes('xml') ||
      ct.includes('zip')
    ) {
      return false;
    }
  }
  if (NON_IMAGE_EXT_RE.test(url)) return false;
  return RASTER_IMG_EXT_RE.test(url);
}

/**
 * Stream just enough bytes from an image URL to determine its width x height.
 * Stops downloading as soon as dimensions are parsed (or after MAX_PROBE_BYTES).
 */
async function probeImageDimensions(targetUrl, cancelled) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12000);
  const cancelCheck = setInterval(() => {
    if (cancelled && cancelled.value) controller.abort();
  }, 200);

  try {
    const res = await axios({
      method: 'GET',
      url: targetUrl,
      timeout: 12000,
      signal: controller.signal,
      responseType: 'stream',
      maxRedirects: 5,
      validateStatus: s => s >= 200 && s < 400,
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5',
      },
    });

    const ct = res.headers['content-type'] || '';
    if (!shouldProbeImageUrl(targetUrl, ct)) {
      if (res.data && res.data.destroy) res.data.destroy();
      clearTimeout(timeoutId);
      clearInterval(cancelCheck);
      return null;
    }

    return await new Promise((resolve) => {
      const chunks = [];
      let totalBytes = 0;
      let settled = false;

      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        clearInterval(cancelCheck);
        try { if (res.data && res.data.destroy) res.data.destroy(); } catch (_) {}
        resolve(val);
      };

      res.data.on('data', (chunk) => {
        chunks.push(chunk);
        totalBytes += chunk.length;
        const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        const dims = parseImageDimensions(combined);
        if (dims) {
          finish(dims);
          return;
        }
        if (totalBytes >= MAX_PROBE_BYTES) {
          finish(null);
        }
      });

      res.data.on('end', () => {
        const combined = chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
        finish(parseImageDimensions(combined));
      });

      res.data.on('error', () => finish(null));
    });
  } catch (_) {
    clearTimeout(timeoutId);
    clearInterval(cancelCheck);
    return null;
  }
}

module.exports = {
  MIN_IMAGE_DIMENSION,
  parseImageDimensions,
  shouldProbeImageUrl,
  probeImageDimensions,
};
