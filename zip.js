(() => {
  const MAX_ENTRIES = 60000;
  const MAX_BYTES = 2 * 1024 * 1024 * 1024;
  const MAX_FILE = 0xffff0000;

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(buf, crc = 0) {
    let c = crc ^ 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  async function crcOfBlob(blob) {
    const reader = blob.stream().getReader();
    let crc = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      crc = crc32(value, crc);
    }
    return crc;
  }

  const enc = new TextEncoder();

  function dosDateTime(ms) {
    let d = new Date(ms);
    if (Number.isNaN(d.getTime())) d = new Date();
    const year = d.getFullYear();
    if (year < 1980) return { time: 0, date: (1 << 5) | 1 };
    const y = Math.min(year, 2107) - 1980;
    return {
      time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
      date: (y << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    };
  }

  class ZipBuilder {
    constructor() {
      this.parts = [];
      this.central = [];
      this.offset = 0;
      this.count = 0;
    }

    fits(size) {
      if (this.count === 0) return true;
      return this.count < MAX_ENTRIES && this.offset + size + 1024 * 1024 < MAX_BYTES;
    }

    static canStore(size) {
      return size <= MAX_FILE;
    }

    add(name, blob, crc, mtime) {
      const size = blob.size;
      if (!ZipBuilder.canStore(size)) throw new Error(tr("Файл слишком большой для ZIP: ", "File is too large for ZIP: ") + name);
      const nameBytes = enc.encode(name);
      const { time, date } = dosDateTime(mtime);

      const local = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint16(10, time, true);
      lv.setUint16(12, date, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      local.set(nameBytes, 30);

      const rec = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(rec.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, time, true);
      cv.setUint16(14, date, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, this.offset, true);
      rec.set(nameBytes, 46);

      this.parts.push(local, blob);
      this.central.push(rec);
      this.offset += local.length + size;
      this.count++;
    }

    finish() {
      const cdSize = this.central.reduce((s, r) => s + r.length, 0);
      const end = new Uint8Array(22);
      const ev = new DataView(end.buffer);
      ev.setUint32(0, 0x06054b50, true);
      ev.setUint16(8, this.count, true);
      ev.setUint16(10, this.count, true);
      ev.setUint32(12, cdSize, true);
      ev.setUint32(16, this.offset, true);
      return new Blob([...this.parts, ...this.central, end], { type: "application/zip" });
    }
  }

  globalThis.DceZip = { ZipBuilder, crcOfBlob };
})();
