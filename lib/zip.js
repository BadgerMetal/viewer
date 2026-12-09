// ZIP reader: a .zip (Blob / File) -> its files, using the browser's own DecompressionStream for deflate.
//   ZIP.list(blob)      -> [{ path, name, size, method, encrypted, dir }]
//   ZIP.files(blob, keep) -> [File] for each entry whose name passes keep(name) (default: every file)
// Handles stored (0) and deflate (8) entries, ZIP64 sizes/offsets, UTF-8 or CP437 names. Encrypted entries and
// other methods (bzip2, LZMA, ...) are skipped with a reason in .skipped. No dependencies; also runs in Node 18+.
(function (root) {
  const CP437 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';
  const decodeName = (b, utf8) => utf8 ? new TextDecoder().decode(b) : Array.from(b, c => c < 128 ? String.fromCharCode(c) : CP437[c - 128]).join('');

  async function readCentral(blob) {
    // End of central directory: in the last 22 + 65535 (comment) bytes
    const tailLen = Math.min(blob.size, 22 + 65535);
    const tail = new DataView(await blob.slice(blob.size - tailLen).arrayBuffer());
    let eocd = -1;
    for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('not a zip file (no central directory)');
    let count = tail.getUint16(eocd + 10, true), cdSize = tail.getUint32(eocd + 12, true), cdOff = tail.getUint32(eocd + 16, true);
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {   // ZIP64: locator sits just before the EOCD
      const loc = eocd - 20;
      if (loc < 0 || tail.getUint32(loc, true) !== 0x07064b50) throw new Error('broken ZIP64 file');
      const z64 = Number(tail.getBigUint64(loc + 8, true));
      const r = new DataView(await blob.slice(z64, z64 + 56).arrayBuffer());
      if (r.getUint32(0, true) !== 0x06064b50) throw new Error('broken ZIP64 file');
      count = Number(r.getBigUint64(32, true)); cdSize = Number(r.getBigUint64(40, true)); cdOff = Number(r.getBigUint64(48, true));
    }
    const cd = new DataView(await blob.slice(cdOff, cdOff + cdSize).arrayBuffer());
    const out = [];
    for (let p = 0, n = 0; n < count && p + 46 <= cd.byteLength; n++) {
      if (cd.getUint32(p, true) !== 0x02014b50) throw new Error('broken zip central directory');
      const flags = cd.getUint16(p + 8, true), method = cd.getUint16(p + 10, true);
      let csize = cd.getUint32(p + 20, true), size = cd.getUint32(p + 24, true);
      const nlen = cd.getUint16(p + 28, true), xlen = cd.getUint16(p + 30, true), clen = cd.getUint16(p + 32, true);
      let off = cd.getUint32(p + 42, true);
      const path = decodeName(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nlen), flags & 0x800);
      // ZIP64 extra field (id 1): the 0xffffffff fields, in order size, csize, offset
      for (let x = p + 46 + nlen, xe = x + xlen; x + 4 <= xe;) {
        const id = cd.getUint16(x, true), len = cd.getUint16(x + 2, true);
        if (id === 1) {
          let q = x + 4;
          if (size === 0xffffffff) { size = Number(cd.getBigUint64(q, true)); q += 8; }
          if (csize === 0xffffffff) { csize = Number(cd.getBigUint64(q, true)); q += 8; }
          if (off === 0xffffffff) { off = Number(cd.getBigUint64(q, true)); q += 8; }
        }
        x += 4 + len;
      }
      const dir = path.endsWith('/') || path.endsWith('\\');
      out.push({ path, name: path.split(/[\\/]/).filter(Boolean).pop() || path, size, csize, method, off, encrypted: !!(flags & 1), dir });
      p += 46 + nlen + xlen + clen;
    }
    return out;
  }

  async function extract(blob, e) {
    const h = new DataView(await blob.slice(e.off, e.off + 30).arrayBuffer());
    if (h.getUint32(0, true) !== 0x04034b50) throw new Error('broken zip entry: ' + e.path);
    const start = e.off + 30 + h.getUint16(26, true) + h.getUint16(28, true);
    const raw = blob.slice(start, start + e.csize);
    if (e.method === 0) return raw;
    const ds = raw.stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Response(ds).blob();
  }

  async function files(blob, keep = () => true) {
    const list = await readCentral(blob), out = [], skipped = [];
    for (const e of list) {
      if (e.dir || e.name.startsWith('.') || /(^|\/)__MACOSX\//.test(e.path) || !keep(e.name)) continue;
      if (e.encrypted) { skipped.push(e.path + ' (password protected)'); continue; }
      if (e.method !== 0 && e.method !== 8) { skipped.push(e.path + ' (unsupported compression ' + e.method + ')'); continue; }
      const data = await extract(blob, e);
      const f = new File([data], e.name);
      f.zipPath = e.path;
      out.push(f);
    }
    out.skipped = skipped;
    return out;
  }

  const ZIP = { list: readCentral, files };
  if (typeof module !== 'undefined' && module.exports) module.exports = ZIP; else root.ZIP = ZIP;
})(typeof window !== 'undefined' ? window : globalThis);
