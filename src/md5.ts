// RFC 1321 MD5 for Qobuz's request signatures. QuickJS has no Web Crypto API.
const shifts = [[7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21]];
const constants = Array.from({ length: 64 }, (_, i) => Math.floor(2 ** 32 * Math.abs(Math.sin(i + 1))));

export function md5(value: string): string {
  const utf8 = encodeURIComponent(value).replace(/%([0-9a-f]{2})/gi, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16)));
  const size = Math.ceil((utf8.length + 9) / 64) * 64;
  const bytes = new Uint8Array(size);
  for (let i = 0; i < utf8.length; i++) bytes[i] = utf8.charCodeAt(i);
  bytes[utf8.length] = 0x80;
  const words = new DataView(bytes.buffer);
  words.setUint32(size - 8, utf8.length * 8, true);
  words.setUint32(size - 4, Math.floor(utf8.length / 2 ** 29), true);

  const state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  for (let offset = 0; offset < size; offset += 64) {
    let [a, b, c, d] = state;
    for (let i = 0; i < 64; i++) {
      const round = i >>> 4;
      const f = [(b & c) | (~b & d), (d & b) | (~d & c), b ^ c ^ d, c ^ (b | ~d)][round];
      const word = [i, (5 * i + 1) % 16, (3 * i + 5) % 16, (7 * i) % 16][round];
      const shift = shifts[round][i % 4];
      const sum = (a + f + constants[i] + words.getUint32(offset + word * 4, true)) | 0;
      [a, b, c, d] = [d, (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0, b, c];
    }
    state[0] += a;
    state[1] += b;
    state[2] += c;
    state[3] += d;
    for (let i = 0; i < 4; i++) state[i] |= 0;
  }
  for (let i = 0; i < 4; i++) words.setUint32(i * 4, state[i], true);
  return Array.from(bytes.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
