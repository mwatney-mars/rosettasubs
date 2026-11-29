import zlib from 'zlib';

export const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256" fill="none">
  <rect x="8" y="8" width="240" height="240" rx="48" fill="#141415" stroke="#2c2c30" stroke-width="4" />
  <rect x="36" y="48" width="184" height="160" rx="16" fill="#19191b" stroke="#26262a" stroke-width="2" />
  <text x="56" y="96" fill="#85858b" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-weight="500" font-size="18" letter-spacing="0.5">00:01:24</text>
  <rect x="56" y="132" width="144" height="14" rx="4" fill="#ededed" />
  <rect x="56" y="158" width="108" height="12" rx="4" fill="#e5a93c" />
</svg>`;

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function inRoundedRect(x: number, y: number, rx: number, ry: number, rw: number, rh: number, rad: number): boolean {
  if (x < rx || x >= rx + rw || y < ry || y >= ry + rh) return false;
  const cx = x < rx + rad ? rx + rad : x > rx + rw - rad - 1 ? rx + rw - rad - 1 : x;
  const cy = y < ry + rad ? ry + rad : y > ry + rh - rad - 1 ? ry + rh - rad - 1 : y;
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= rad * rad;
}

function buildLogoPng(): Buffer {
  const width = 256;
  const height = 256;
  const raw = Buffer.alloc((width * 4 + 1) * height);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const idx = rowStart + 1 + x * 4;
      let r = 0, g = 0, b = 0, a = 0;

      if (inRoundedRect(x, y, 6, 6, 244, 244, 50)) {
        r = 0x2c; g = 0x2c; b = 0x30; a = 255;
      }
      if (inRoundedRect(x, y, 10, 10, 236, 236, 46)) {
        r = 0x14; g = 0x14; b = 0x15; a = 255;
      }
      if (inRoundedRect(x, y, 35, 47, 186, 162, 17)) {
        r = 0x26; g = 0x26; b = 0x2a; a = 255;
      }
      if (inRoundedRect(x, y, 37, 49, 182, 158, 15)) {
        r = 0x19; g = 0x19; b = 0x1b; a = 255;
      }
      if (inRoundedRect(x, y, 56, 82, 76, 8, 2)) {
        r = 0x85; g = 0x85; b = 0x8b; a = 255;
      }
      if (inRoundedRect(x, y, 56, 132, 144, 14, 4)) {
        r = 0xed; g = 0xed; b = 0xed; a = 255;
      }
      if (inRoundedRect(x, y, 56, 158, 108, 12, 4)) {
        r = 0xe5; g = 0xa9; b = 0x3c; a = 255;
      }

      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
      raw[idx + 3] = a;
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

export const LOGO_PNG = buildLogoPng();
