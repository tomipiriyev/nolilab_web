// Simulated ESP32 in flash mode: answers esptool-js over a fake Web Serial port and keeps a 4 MB flash in memory.
export function makeDevice(flash) {
  const END = 192, ESC = 219, E_END = 220, E_ESC = 221;
  const st = { ops: {}, writes: [], bauds: [], badChecksums: 0, stub: false, resets: 0 };
  let ctl = null, readable = null, writable = null, opened = false, rx = null, esc = false, rts = false;
  const u32 = (a, o) => (a[o] | (a[o + 1] << 8) | (a[o + 2] << 16) | (a[o + 3] << 24)) >>> 0;
  const raw = (bytes) => { if (ctl) ctl.enqueue(new Uint8Array(bytes)); };
  const slip = (bytes) => {
    const o = [END];
    for (const b of bytes) { if (b === END) o.push(ESC, E_END); else if (b === ESC) o.push(ESC, E_ESC); else o.push(b); }
    o.push(END); raw(o);
  };
  const reply = (op, val = 0) => {
    const n = st.stub ? 2 : 4;
    slip([1, op, n, 0, val & 255, (val >>> 8) & 255, (val >>> 16) & 255, (val >>> 24) & 255, ...new Array(n).fill(0)]);
  };
  function handle(p) {
    if (p.length < 8 || p[0] !== 0) return;
    const op = p[1], data = p.subarray(8);
    st.ops[op] = (st.ops[op] || 0) + 1;
    if (op === 0x08) { for (let i = 0; i < 8; i++) reply(op, 0x20120707); return; }
    if (op === 0x0a) { reply(op, u32(data, 0) === 0x40001000 ? 0x00f01d83 : 0); return; }
    if (op === 0x0f) st.bauds.push(u32(data, 0));
    if (op === 0x10) st.writes.push({ size: u32(data, 0), blocks: u32(data, 4), blockSize: u32(data, 8), address: u32(data, 12), chunks: [] });
    if (op === 0x11) {
      const len = u32(data, 0), body = data.slice(16, 16 + len);
      let x = 0xef; for (const b of body) x ^= b;
      if (x !== u32(p, 4)) st.badChecksums++;
      st.writes[st.writes.length - 1].chunks.push(body);
    }
    reply(op);
    if (op === 0x06) { st.stub = true; slip([0x4f, 0x48, 0x41, 0x49]); }   // "OHAI"
  }
  function feed(chunk) {
    for (const b of chunk) {
      if (b === END) { if (rx && rx.length) { handle(Uint8Array.from(rx)); rx = null; } else rx = []; continue; }
      if (!rx) continue;
      if (esc) { rx.push(b === E_END ? END : ESC); esc = false; } else if (b === ESC) esc = true; else rx.push(b);
    }
  }
  const port = {
    get readable() {
      if (!opened) return null;
      if (!readable) readable = new ReadableStream({ start(c) { ctl = c; }, cancel() { readable = null; ctl = null; } });
      return readable;
    },
    get writable() {
      if (!opened) return null;
      if (!writable) writable = new WritableStream({ write(c) { feed(c); } });
      return writable;
    },
    getInfo: () => ({ usbVendorId: 0x1a86, usbProductId: 0x7523 }),
    async open(o) { if (opened) throw new Error('already open'); opened = true; st.bauds.push('open ' + o.baudRate); },
    async close() { opened = false; readable = null; writable = null; ctl = null; },
    async setSignals(s) { if ('requestToSend' in s) { if (rts && !s.requestToSend) { st.resets++; raw([10]); } rts = s.requestToSend; } },
    addEventListener() {}, removeEventListener() {}, async forget() {},
  };
  async function finish() {     // what the chip does: erase the sectors, then write the unpacked data
    for (const w of st.writes) {
      const z = new Blob(w.chunks).stream().pipeThrough(new DecompressionStream('deflate'));
      w.data = new Uint8Array(await new Response(z).arrayBuffer());
      const from = Math.floor(w.address / 4096) * 4096, to = Math.ceil((w.address + w.size) / 4096) * 4096;
      flash.fill(0xff, from, to); flash.set(w.data, w.address);
    }
  }
  return { port, st, finish };
}
export const sha = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
