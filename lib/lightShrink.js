// Light copies of very large scans (Mohamed Said, 18 Dec 2026). Romexis
// exports a whole case as one multi-frame DICOM file: 350 MB for a big FOV,
// close to 900 MB for an endo scan at 0.08 mm. That is more than the server's
// temporary disk (about 500 MB) and memory allow, so the file is never stored:
// frames are averaged k x k x k as they stream in from Drive, and ITK reads the
// geometry from a two-frame miniature of the file. Checked against ITK's own
// BinShrink on NABELA's case at k = 2 and k = 3: identical voxels and geometry.
import fs from "node:fs";
import path from "node:path";

function findTag(buf, g, e, vr) {
  const pat = Buffer.from([g & 0xff, g >> 8, e & 0xff, e >> 8, vr.charCodeAt(0), vr.charCodeAt(1)]);
  return buf.indexOf(pat);
}
// The Pixel Data tag bytes (E0 7F 10 00) can also occur by chance inside the
// pixels, so take the first occurrence that is a real element header: VR OW/OB
// and a length that matches rows x columns x frames x 2.
export function findPixelTag(buf) {
  const pat = Buffer.from([0xe0, 0x7f, 0x10, 0x00]);
  for (let i = buf.indexOf(pat); i >= 0; i = buf.indexOf(pat, i + 1)) {
    if (buf.length < i + 12) return { pending: true };
    const vr = buf.toString("latin1", i + 4, i + 6);
    if (vr === "OW" || vr === "OB") return { at: i, len: buf.readUInt32LE(i + 8) };
  }
  return null;
}
function readUS(buf, g, e) { const i = findTag(buf, g, e, "US"); return i < 0 ? null : buf.readUInt16LE(i + 8); }
function readStr(buf, g, e, vr) { const i = findTag(buf, g, e, vr); if (i < 0) return null; const n = buf.readUInt16LE(i + 6); return buf.toString("latin1", i + 8, i + 8 + n).trim(); }

export class BigFrameShrinker {
  constructor(miniPath, targetVoxels) { this.miniPath = miniPath; this.target = targetVoxels; this.head = []; this.headLen = 0; this.ready = false; this.failed = null; }
  push(chunk) {
    if (this.failed) return;
    try { this.ready ? this._pix(chunk) : this._head(chunk); } catch (e) { this.failed = e; }
  }
  _head(chunk) {
    this.head.push(Buffer.from(chunk)); this.headLen += chunk.length;
    const buf = Buffer.concat(this.head);
    const found = findPixelTag(buf);
    if (!found || found.pending) { if (buf.length > 32 << 20) throw new Error("No pixel data found"); return; }
    const pixTag = found.at, pixLen = found.len;
    if (pixLen === 0xffffffff) throw new Error("Compressed pixel data");
    const rows = readUS(buf, 0x28, 0x10), cols = readUS(buf, 0x28, 0x11), bits = readUS(buf, 0x28, 0x100), rep = readUS(buf, 0x28, 0x103);
    const nz = parseInt(readStr(buf, 0x28, 0x08, "IS") || "0", 10);
    if (!rows || !cols || bits !== 16 || !(nz > 2) || rows * cols * 2 * nz !== pixLen) throw new Error("Unexpected DICOM layout");
    this.nx = cols; this.ny = rows; this.nz = nz; this.signed = rep === 1;
    this.headBuf = buf.subarray(0, pixTag + 12); this.pixTag = pixTag;
    const vox = cols * rows * nz;
    this.k = Math.max(1, Math.ceil(Math.cbrt(vox / this.target) - 1e-9));
    const k = this.k;
    this.ox = Math.floor(cols / k); this.oy = Math.floor(rows / k); this.oz = Math.floor(nz / k);
    this.sum = new Float64Array(this.ox * this.oy); // one output slab at a time
    this.outF = new Float32Array(this.ox * this.oy * this.oz);
    this.frameBytes = cols * rows * 2; this.frame = Buffer.alloc(this.frameBytes); this.fill = 0; this.z = 0;
    this.first2 = Buffer.alloc(2 * this.frameBytes); this.first2Fill = 0;
    this.ready = true;
    const rest = buf.subarray(pixTag + 12);
    this.head = null;
    if (rest.length) this._pix(rest);
  }
  _pix(chunk) {
    let off = 0;
    while (off < chunk.length && this.z < this.nz) {
      const n = Math.min(this.frameBytes - this.fill, chunk.length - off);
      chunk.copy ? chunk.copy(this.frame, this.fill, off, off + n) : this.frame.set(chunk.subarray(off, off + n), this.fill);
      if (this.first2Fill < this.first2.length) { const m = Math.min(n, this.first2.length - this.first2Fill); this.first2.set(chunk.subarray(off, off + m), this.first2Fill); this.first2Fill += m; }
      this.fill += n; off += n;
      if (this.fill === this.frameBytes) { this._frame(); this.fill = 0; this.z++; }
    }
  }
  _frame() {
    const { nx, k, ox, oy } = this; const zo = Math.floor(this.z / k);
    if (zo >= this.oz) return;
    const T = this.signed ? Int16Array : Uint16Array;
    const F = new T(this.frame.buffer, this.frame.byteOffset, nx * this.ny);
    const sum = this.sum;
    for (let y = 0; y < oy * k; y++) {
      const yo = Math.floor(y / k), row = y * nx, base = yo * ox;
      for (let x = 0; x < ox * k; x++) sum[base + Math.floor(x / k)] += F[row + x];
    }
    if (this.z % k === k - 1) {
      const n = k * k * k, o = zo * ox * oy;
      for (let i = 0; i < sum.length; i++) { this.outF[o + i] = sum[i] / n; sum[i] = 0; }
    }
  }
  async finish(out) {
    if (this.failed) throw this.failed;
    if (!this.ready || this.z < this.nz) throw new Error("Incomplete pixel data");
    const { gdcmReadImageNode, nrrdWriteImageNode } = await import("@itk-wasm/image-io");
    const { readDicomTagsNode } = await import("@itk-wasm/dicom");
    // Miniature: same header, 2 frames, for ITK's geometry and rescale tags.
    const nfTag = findTag(this.headBuf, 0x28, 0x08, "IS"); const nfLen = this.headBuf.readUInt16LE(nfTag + 6);
    const mini = Buffer.concat([this.headBuf, this.first2]);
    Buffer.from("2".padEnd(nfLen, " "), "latin1").copy(mini, nfTag + 8);
    mini.writeUInt32LE(2 * this.frameBytes, this.pixTag + 8);
    fs.writeFileSync(this.miniPath, mini);
    const { image: info } = await gdcmReadImageNode(this.miniPath, { informationOnly: true });
    const { tags } = await readDicomTagsNode(this.miniPath, { tagsToRead: { tags: ["0028|1052", "0028|1053", "0028|1050", "0028|1051"] } });
    fs.rmSync(this.miniPath, { force: true });
    const tg = Object.fromEntries(tags.map(([a, b]) => [a, String(b).trim()]));
    const intercept = Number(tg["0028|1052"] || 0), slope = Number(tg["0028|1053"] || 1);
    const data = new Int16Array(this.outF.length);
    for (let i = 0; i < data.length; i++) data[i] = Math.round(this.outF[i] * slope + intercept);
    const k = this.k;
    const sp = info.spacing.map(Math.abs);
    const dir = Array.from(info.direction);
    if (info.spacing[2] < 0) { dir[6] = -dir[6]; dir[7] = -dir[7]; dir[8] = -dir[8]; }
    const origin = info.origin.slice();
    for (let d = 0; d < 3; d++) for (let r = 0; r < 3; r++) origin[r] += dir[r * 3 + d] * sp[d] * (k - 1) / 2;
    const image = { imageType: { dimension: 3, componentType: "int16", pixelType: "Scalar", components: 1 }, name: "light",
      origin, spacing: sp.map((v) => v * k), direction: new Float64Array(dir), size: [this.ox, this.oy, this.oz], data, metadata: new Map() };
    await nrrdWriteImageNode(image, out, { useCompression: true });
    const first = (v) => Number(String(v || "").split("\\")[0]);
    const w = first(tg["0028|1051"]), l = first(tg["0028|1050"]);
    return { k, size: image.size, window: w > 0 ? { width: w, level: l } : null };
  }
}
