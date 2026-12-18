import { deflateSync, inflateSync } from "node:zlib";

const signature = Buffer.from("89504e470d0a1a0a", "hex");
const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n;
});

function crc32(bytes, start, end) {
  let crc = -1;
  for (let i = start; i < end; i++) crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  return ~crc >>> 0;
}

function paeth(left, up, corner) {
  const a = Math.abs(up - corner), b = Math.abs(left - corner), c = Math.abs(left + up - 2 * corner);
  return a <= b && a <= c ? left : b <= c ? up : corner;
}

function unfilter(compressed, width, height, channels) {
  const stride = width * channels + 1;
  const expected = stride * height;
  let raw;
  try {
    const { buffer, engine } = inflateSync(compressed, { maxOutputLength: expected, info: true });
    if (buffer.length !== expected || engine.bytesWritten !== compressed.length) return null;
    raw = buffer;
  } catch {
    return null;
  }

  const rgba = new Uint8Array(width * height * 4);
  let pos = 0, dest = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    if (filter > 4) return null;
    const end = pos + stride - 1;
    for (let x = 0; pos < end; x++, pos++) {
      const left = x >= channels ? raw[pos - channels] : 0;
      const up = y ? raw[pos - stride] : 0;
      const corner = y && x >= channels ? raw[pos - stride - channels] : 0;
      const predictor = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up :
        filter === 3 ? (left + up) >>> 1 : paeth(left, up, corner);
      raw[pos] += predictor;
      rgba[dest++] = raw[pos];
      if (channels === 3 && dest % 4 === 3) rgba[dest++] = 255;
    }
  }
  return { width, height, rgba };
}

export function decodePng(data) {
  if (!(data instanceof Uint8Array)) return null;
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.length < 57 || !bytes.subarray(0, 8).equals(signature) ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString("latin1", 12, 16) !== "IHDR") return null;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const depth = bytes[24], color = bytes[25], interlace = bytes[28];
  if (!width || !height || width > 0x7fffffff || height > 0x7fffffff ||
      !depths[color]?.includes(depth) || bytes[26] || bytes[27] || interlace > 1) return null;

  const chunks = [];
  let dataSize = 0, endedData = false, palette = false;
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(pos), end = pos + 8 + length;
    if (end + 4 > bytes.length || length > 0x7fffffff ||
        crc32(bytes, pos + 4, end) !== bytes.readUInt32BE(end)) return null;
    const type = bytes.toString("latin1", pos + 4, pos + 8);
    if (!/^[a-zA-Z]{2}[A-Z][a-zA-Z]$/.test(type)) return null;
    if (type === "IHDR") {
      if (pos !== 8) return null;
    } else if (type === "PLTE") {
      if (palette || chunks.length || color === 0 || color === 4 || !length ||
          length % 3 || length > 768 || (color === 3 && length > 3 * 2 ** depth)) return null;
      palette = true;
    } else if (type === "IDAT") {
      if (endedData || (color === 3 && !palette)) return null;
      chunks.push(bytes.subarray(pos + 8, end));
      dataSize += length;
    } else if (type === "IEND") {
      if (length || end + 4 !== bytes.length || !dataSize) return null;
      if (width * height > 64_000_000 || depth !== 8 || interlace || ![2, 6].includes(color)) {
        return { width, height, rgba: null };
      }
      return unfilter(Buffer.concat(chunks, dataSize), width, height, color === 6 ? 4 : 3);
    } else {
      if (type[0] === type[0].toUpperCase()) return null;
      if (chunks.length) endedData = true;
    }
    pos = end + 4;
  }
  return null;
}

function chunk(type, payload) {
  const bytes = Buffer.allocUnsafe(12 + payload.length);
  bytes.writeUInt32BE(payload.length);
  bytes.write(type, 4, 4, "ascii");
  bytes.set(payload, 8);
  bytes.writeUInt32BE(crc32(bytes, 4, bytes.length - 4), bytes.length - 4);
  return bytes;
}

export function encodePng(width, height, rgba) {
  if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 0x7fffffff) ||
      !(rgba instanceof Uint8Array || rgba instanceof Uint8ClampedArray) || rgba.length !== width * height * 4) {
    throw new RangeError("Expected positive PNG dimensions and exactly four bytes per pixel");
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4;
  const rows = Buffer.allocUnsafe((stride + 1) * height);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    rows[pos++] = 1;
    const start = y * stride;
    for (let x = 0; x < stride; x++) {
      rows[pos++] = rgba[start + x] - (x < 4 ? 0 : rgba[start + x - 4]);
    }
  }
  return Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
