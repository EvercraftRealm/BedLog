import pako from "./vendor/pako/index.js";

const PREFIX = "deflate-v1:";
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const MAX_INFLATED_BYTES = 48_000;

function toBase64(bytes) {
  let result = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    result += BASE64[a >> 2] + BASE64[((a & 3) << 4) | (b >> 4)];
    result += i + 1 < bytes.length ? BASE64[((b & 15) << 2) | (c >> 6)] : "=";
    result += i + 2 < bytes.length ? BASE64[c & 63] : "=";
  }
  return result;
}

function fromBase64(text) {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    throw new Error("Invalid Base64 in DEFLATE log segment");
  }
  const padding = text.endsWith("==") ? 2 : Number(text.endsWith("="));
  const bytes = new Uint8Array(text.length / 4 * 3 - padding);
  for (let i = 0, j = 0; i < text.length; i += 4) {
    const a = BASE64.indexOf(text[i]);
    const b = BASE64.indexOf(text[i + 1]);
    const c = BASE64.indexOf(text[i + 2]);
    const d = BASE64.indexOf(text[i + 3]);
    bytes[j++] = (a << 2) | (b >> 4);
    if (c >= 0) bytes[j++] = (b << 4) | (c >> 2);
    if (d >= 0) bytes[j++] = (c << 6) | d;
  }
  return bytes;
}

export const segmentCodec = {
  encode(json) {
    // A UTF-16 code unit requires at most three UTF-8 bytes.
    if (json.length * 3 > MAX_INFLATED_BYTES) return json;
    const stored = PREFIX + toBase64(pako.deflate(json, { level: 1 }));
    return stored.length < json.length ? stored : json;
  },

  decode(stored) {
    if (!stored.startsWith(PREFIX)) return stored;
    const inflater = new pako.Inflate({ windowBits: 15, to: "string", chunkSize: 4096 });
    const chunks = [];
    inflater.onData = (chunk) => {
      chunks.push(chunk);
      if (inflater.strm.total_out > MAX_INFLATED_BYTES) {
        throw new Error("DEFLATE log segment exceeds the size limit");
      }
    };
    if (!inflater.push(fromBase64(stored.slice(PREFIX.length)), false) || !inflater.ended || inflater.err
        || inflater.strm.total_out > MAX_INFLATED_BYTES) {
      throw new Error("Invalid DEFLATE log segment");
    }
    return chunks.join("");
  }
};
