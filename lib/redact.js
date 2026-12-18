// PDF redaction for the "Redact…" tool: find what names the customer (company name, address, phone, e-mail, web site,
// proprietary notice, logos) and who drew / checked / approved it (title block and revision table initials), and
// write a new PDF where every page is a flat picture with those spots painted out. Nothing of the original survives
// under the boxes: no text layer, no vectors, no document properties.
// REDACT.readPage / REDACT.detect are pure (browser + Node, pdf.js passed in); REDACT.writePdf needs CompressionStream.
(function (root) {
  'use strict';
  const REDACT = {};
  const mul = (a, b) => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
  const app = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

  // ---------- what's on a page: text runs, pictures, filled shapes (all in page points, y down, as displayed) ----------
  // -> { w, h, items: [{ s, x, y, ang, w, h }], imgs: [[x0, y0, x1, y1]], fills: [{ b: [x0, y0, x1, y1], n, curves }] }
  REDACT.readPage = async (pdfjs, pg) => {
    const O = pdfjs.OPS, vp = pg.getViewport({ scale: 1 });
    const tc = await pg.getTextContent();
    const items = [];
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) continue;
      const t = mul(vp.transform, it.transform);
      const h = it.height || Math.hypot(t[2], t[3]) || 8;
      items.push({ s: it.str, x: t[4], y: t[5], ang: Math.atan2(t[1], t[0]), w: it.width || 0, h });
    }
    const ol = await pg.getOperatorList();
    const fns = ol.fnArray, args = ol.argsArray;
    const imgs = [], fills = [];
    let ctm = vp.transform, white = false, stack = [];
    let box = null, n = 0, curves = 0, rect = 0;
    const grow = (x, y) => { const p = app(ctm, x, y); if (!box) box = [p[0], p[1], p[0], p[1]]; else { if (p[0] < box[0]) box[0] = p[0]; if (p[1] < box[1]) box[1] = p[1]; if (p[0] > box[2]) box[2] = p[0]; if (p[1] > box[3]) box[3] = p[1]; } };
    const done = (fill) => { if (fill && box && !white && !(rect && n === rect)) fills.push({ b: box, n, curves }); box = null; n = curves = rect = 0; };
    const unit = () => { const q = [[0, 0], [1, 0], [1, 1], [0, 1]].map(c => app(ctm, c[0], c[1])); const xs = q.map(c => c[0]), ys = q.map(c => c[1]); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; };
    for (let i = 0; i < fns.length; i++) {
      const fn = fns[i], a = args[i];
      switch (fn) {
        case O.save: stack.push([ctm, white]); break;
        case O.restore: if (stack.length) [ctm, white] = stack.pop(); break;
        case O.transform: ctm = mul(ctm, a); break;
        case O.paintFormXObjectBegin: stack.push([ctm, white]); if (a && a[0]) ctm = mul(ctm, a[0]); break;
        case O.paintFormXObjectEnd: if (stack.length) [ctm, white] = stack.pop(); break;
        case O.setFillRGBColor: white = a[0] >= 250 && a[1] >= 250 && a[2] >= 250; break;
        case O.constructPath: {
          const ops = a[0], v = a[1]; let j = 0;
          for (const op of ops) {
            if (op === O.moveTo) { grow(v[j], v[j + 1]); j += 2; }
            else if (op === O.lineTo) { grow(v[j], v[j + 1]); j += 2; n++; }
            else if (op === O.curveTo) { grow(v[j], v[j + 1]); grow(v[j + 2], v[j + 3]); grow(v[j + 4], v[j + 5]); j += 6; n++; curves++; }
            else if (op === O.curveTo2 || op === O.curveTo3) { grow(v[j], v[j + 1]); grow(v[j + 2], v[j + 3]); j += 4; n++; curves++; }
            else if (op === O.rectangle) { grow(v[j], v[j + 1]); grow(v[j] + v[j + 2], v[j + 1] + v[j + 3]); j += 4; n++; rect++; }
          }
          break;
        }
        case O.fill: case O.eoFill: case O.fillStroke: case O.eoFillStroke: case O.closeFillStroke: case O.closeEOFillStroke: done(true); break;
        case O.stroke: case O.closeStroke: case O.endPath: done(false); break;
        case O.paintImageXObject: case O.paintInlineImageXObject: case O.paintImageMaskXObject: case O.paintJpegXObject: imgs.push(unit()); break;
      }
    }
    return { w: vp.width, h: vp.height, items, imgs, fills };
  };

  // ---------- vocabulary ----------
  const up = (s) => s.toUpperCase();
  const toks = (s) => up(s).replace(/[^A-Z0-9&]+/g, ' ').trim().split(' ').filter(Boolean);
  const wn = (s) => up(s).replace(/[^A-Z0-9/]/g, '');            // a word as a label is spelled: CHK'D -> CHKD, Q.A. -> QA
  const SUF = new Set(['INC', 'INCORPORATED', 'LLC', 'CORP', 'CORPORATION', 'LTD', 'LIMITED', 'GMBH', 'LLP', 'PLC', 'SPA', 'SRL', 'BV', 'AG', 'COMPANY', 'CO']);
  const LABELS = new Set(('DRAWN|DRAWN BY|DRWN|DRWN BY|DWN|DWN BY|DRN|DR BY|DWG BY|DRAWING BY|DESIGNED|DESIGNED BY|DESIGN BY|DESIGNER|DSGN|DSGN BY|' +
    'CHECKED|CHECKED BY|CHK|CHKD|CHK BY|CHKD BY|CKD|CKD BY|CHECKER|APPROVED|APPROVED BY|APPR|APPD|APPVD|APVD|APP|APPD BY|APPR BY|' +
    'ENG APPR|ENG APPROVAL|ENG APPD|ENG|ENGR|ENGINEER|ENG MANAGER|MFG APPR|MFG APPROVAL|MFG APPD|MFG|MFG ENG|QA|QC|QA APPR|' +
    'BY|REVD BY|REVISED BY|REV BY|MADE BY|CREATED BY|AUTHOR|MODIFIED BY|RELEASED BY|ISSUED BY|REVIEWED|REVIEWED BY|' +
    'PROJECT ENGINEER|PROJ ENG|RESP ENG|INITIALS|DRAFTER|DRAFTSMAN|DFTR|DETAILER|DETAILED BY|DRAWN/ORGIN|PROJECT MANAGER|' +
    'ATTN|CONTACT|SALESMAN|SALES REP|ESTIMATOR|MANUFACTURING|ANALYSIS|STRESS|MANAGER|DRAFT|DRAFTED BY|PM|MFG ENGR|RESP ENGR').split('|'));
  const LABELW = new Set(); for (const l of LABELS) for (const w of l.split(' ')) LABELW.add(w);
  // title-block and shop words that sit where a name could: never a person
  const STOP = new Set(('DATE NAME TITLE SCALE SIZE REV REVISION REVISIONS SHEET DWG NO NUMBER PART MATERIAL MATL FINISH WEIGHT DESCRIPTION DIRECTORY ' +
    'REF REQ REQD QTY TOLERANCE TOLERANCES UNLESS OTHERWISE SPECIFIED NOTED DIMENSIONS INCHES INCH MM ANGLE ANGLES THIRD FIRST PROJECTION COMMENTS ' +
    'NEXT ASSY USED ON APPLICATION DO NOT DRAWING NONE NA TBD SEE NOTE NOTES ECN ECO ECR ZONE ITEM PROJECT JOB CUSTOMER CLIENT ORDER PO INITIAL ' +
    'RELEASE RELEASED PRODUCTION PROTOTYPE STEEL ALUMINUM STAINLESS SS CRS HRS HRPO AL TYP THRU MAX MIN STOCK AS PER OF THE AND FOR IN TO IS ARE ALL ' +
    'FRACTIONAL ANGULAR DECIMAL BEND MACH INTERPRET GEOMETRIC TOLERANCING PLACE TWO THREE MODEL FILE TYPE CODE CAGE FSCM UNITS LBS KG NTS FULL ' +
    'APPROVAL APPROVALS SIGNATURE STATUS CLASS LEVEL VIEW SECTION DETAIL SURFACE BREAK EDGES SHARP REMOVE BURRS WELD PAINT COLOR BLACK WHITE ' +
    'GALV GALVANIZED ZINC PLATE PLATED ANODIZE ANODIZED POWDER COAT MILL RAW OPEN YES NO OK NEW OLD CHANGE CHANGED ADDED REMOVED UPDATED WAS ' +
    'LOC LOCATION DEPT GROUP SERIES LINE UNIT EA EACH PCS PC SET LOT FAB CUT FORM LASER FLAT PATTERN GA GAUGE THK THICK THICKNESS LENGTH WIDTH HEIGHT ' +
    'HOLES DOCUMENT US OUR OR CRITERIA WITH REPRINT ANALYSIS METHOD FROM THIS THAT WHEN WILL MUST SHALL ONLY ALSO TEST CERT HEAT XXX XX ASSEMBLY WELDMENT BRACKET COVER PANEL FRAME BASE TOP BOTTOM LEFT RIGHT FRONT BACK SIDE END ENGINEERING MANUFACTURING QUALITY PURCHASING').split(' '));
  // too ordinary to stand for a company on their own (as the first word of its name)
  const COMMON = new Set(('DESIGN GROUP METAL METALS STEEL MACHINE MACHINERY INDUSTRIES INDUSTRIAL PRODUCTS AMERICAN EASTERN WESTERN NORTHERN SOUTHERN ATLANTIC ' +
    'PACIFIC GENERAL NATIONAL UNITED CUSTOM PRECISION MECHANICAL ELECTRIC SYSTEMS TECHNOLOGIES ENGINEERING MANUFACTURING CONSTRUCTION EQUIPMENT ' +
    'STAINLESS STANDARD BENDING MATERIAL PLATE LASER ABOVE MOBILE DRIVE FLUID ROYAL GLOBAL ADVANCED UNIVERSAL QUALITY SUPERIOR PREMIER FIRST').split(' '));
  const STATES = 'AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC';
  const STATE_NAMES = 'Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming';
  const RX = {
    email: /[\w.+-]+@[\w-]+\.[\w.-]+/i,
    url: /\b(?:https?:\/\/|www\.)\S+|\b[\w-]+\.(?:com|net|org|us|biz|io)\b/i,
    phone: /(?:\(\d{3}\)\s*|\b\d{3}[-.\s])\d{3}[-.\s]\d{4}\b/,
    tel: /^(?:TEL|TELEPHONE|PHONE|PH|FAX|MOBILE|CELL)(?:\s+NO)?\s*[.:#]*\s*\+?[\d(][\d\s().-]{5,}/i,
    zip: new RegExp('\\b(?:' + STATES + ')\\.?,?\\s+\\d{5}(?:-\\d{4})?\\b'),
    zipName: new RegExp('\\b(?:' + STATE_NAMES + '),?\\s+\\d{5}(?:-\\d{4})?\\b', 'i'),
    street: /^\d{1,5}\s+(?:[A-Z0-9.'-]+\s+){1,4}(?:ST|STREET|AVE|AVENUE|RD|ROAD|BLVD|BOULEVARD|DRIVE|LANE|HWY|HIGHWAY|ROUTE|PKWY|PARKWAY|TURNPIKE)\b/i,
    cityState: new RegExp("^[A-Za-z .'-]{3,},\\s*(?:" + STATES + ')\\.?$'),
    pobox: /\bP\.?\s?O\.?\s+BOX\s+\d+/i,
    path: /[A-Z]:\\[^\s]+|\\\\[\w.-]+\\\S+/i,
    notice: /PROPRIETARY|CONFIDENTIAL|PROPERTY OF|WRITTEN (?:PERMISSION|CONSENT|AUTHORIZATION)|SOLE PROPERTY|COPYRIGHT|©|ALL RIGHTS RESERVED|IS PROHIBITED|WITHOUT THE (?:EXPRESS|WRITTEN|PRIOR)/i,
    noticeStop: /UNLESS|TOLERANC|DIMENSIONS ARE|APPLICATION|NEXT ASSY|USED ON|DO NOT SCALE|THIRD ANGLE/i,
    own: /BADGER/i,
  };
  const isDate = (t) => /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}$/.test(t) || /^\d{1,2}[-\s]?[A-Z]{3}[-\s]?\d{2,4}$/i.test(t);
  // one word of a name or a set of initials: MTB, S.G., J., Smith, O'Brien, JSMITH
  function personWord(t, alone) {
    t = t.replace(/[,;:]+$/, '');
    if (!alone) t = t.replace(/\d$/, '');                       // "J. SMITH3"
    if (!/^[A-Za-z][A-Za-z.'-]*$/.test(t)) return false;
    const letters = t.replace(/[^A-Za-z]/g, '');
    if (letters.length > 14) return false;
    if (letters.length < 2) return !alone && /\./.test(t);       // "J." only in front of a surname
    const n = up(letters);
    return !STOP.has(n) && !LABELW.has(n);
  }
  function personRun(ph) {
    let n = ph.words.length; while (n > 1 && isDate(ph.words[n - 1].t)) n--;
    const ws = ph.words.slice(0, n);
    return ws.length <= 3 && ws.every(w => personWord(w.t, ws.length === 1)) ? ws : null;
  }
  const isPerson = (ph) => !!personRun(ph);

  // the words a name is matched by: "Acme Life Science, Inc" -> ACME LIFE SCIENCE and ACME
  function keysOf(name, learned) {
    let t = toks(name);
    while (t.length > 1 && (SUF.has(t[t.length - 1]) || t[t.length - 1].length === 1)) t.pop();
    if (!t.length || RX.own.test(name)) return [];
    const out = [];
    if (t.join('').length >= 3 && !(t.length === 1 && (COMMON.has(t[0]) || STOP.has(t[0])))) out.push(t);
    if (t.length > 1 && t[0].length >= (learned ? 6 : 5) && !COMMON.has(t[0]) && !STOP.has(t[0])) out.push([t[0]]);
    return out;
  }

  // ---------- layout: text grouped by direction, then into lines and phrases (words a cell apart) ----------
  function layout(page) {
    const by = new Map();
    for (const it of page.items) {
      let a = it.ang; const q = Math.round(a / (Math.PI / 2));
      if (Math.abs(a - q * Math.PI / 2) < 0.06) a = q * Math.PI / 2;
      const key = Math.round(a * 50);
      if (!by.has(key)) by.set(key, { c: Math.cos(a), s: Math.sin(a), words: [] });
      const F = by.get(key);
      const u = it.x * F.c + it.y * F.s, v = -it.x * F.s + it.y * F.c;
      const L = it.s.length, w = it.w > 0 ? it.w : L * it.h * 0.55;
      const re = /\S+/g; let m;
      while ((m = re.exec(it.s))) F.words.push({ t: m[0], u0: u + w * m.index / L, u1: u + w * (m.index + m[0].length) / L, v, h: it.h, it });
    }
    const frames = [];
    for (const F of by.values()) {
      F.words.sort((a, b) => a.v - b.v || a.u0 - b.u0);
      const lines = []; let line = null;
      for (const w of F.words) {
        if (!line || Math.abs(w.v - line.v) > 0.35 * Math.min(w.h, line.h)) { line = { v: w.v, h: w.h, words: [] }; lines.push(line); }
        line.words.push(w);
      }
      F.phrases = [];
      for (const ln of lines) {
        ln.words.sort((a, b) => a.u0 - b.u0);
        let ph = null;
        for (const w of ln.words) {
          const p = ph && ph.words[ph.words.length - 1];
          // words of one text run stay together; separate runs join only a word space apart (title block cells sit close)
          if (!ph || (w.it !== p.it && w.u0 - p.u1 > 0.5 * Math.max(w.h, p.h)) || w.u0 - p.u1 > 3 * Math.max(w.h, p.h) || Math.max(w.h, p.h) > 1.6 * Math.min(w.h, p.h)) { ph = { words: [], F }; F.phrases.push(ph); }
          ph.words.push(w);
        }
      }
      // a lone initial belongs to the surname after it ("J." "SMITH" set as two runs)
      for (let i = 0; i + 1 < F.phrases.length; i++) {
        const p = F.phrases[i], q = F.phrases[i + 1], lw = p.words[p.words.length - 1];
        if (p.words.length === 1 && /^[A-Z]\.$/.test(lw.t) && Math.abs(q.words[0].v - lw.v) <= 0.35 * lw.h && q.words[0].u0 - lw.u1 > 0 && q.words[0].u0 - lw.u1 <= 1.2 * lw.h) { p.words.push(...q.words); F.phrases.splice(i + 1, 1); }
      }
      for (const ph of F.phrases) {
        ph.text = ph.words.map(w => w.t).join(' ');
        ph.u0 = ph.words[0].u0; ph.u1 = ph.words[ph.words.length - 1].u1;
        ph.v = ph.words[0].v; ph.h = Math.max(...ph.words.map(w => w.h));
      }
      frames.push(F);
    }
    return frames;
  }
  // how many leading words of a phrase spell a label (longest wins); 0 = none
  function labelLen(ph) {
    const ws = ph.words.map(w => wn(w.t));
    for (let n = Math.min(3, ws.length); n >= 1; n--) if (LABELS.has(ws.slice(0, n).join(' '))) { while (n < ws.length && !ws[n]) n++; return n; }
    return 0;
  }
  // "DISEGNATO DA/DRAWN BY": a label after the slash
  const slashLabel = (ph) => { const p = ph.text.split('/'); return p.length > 1 && LABELS.has(p[p.length - 1].trim().split(/\s+/).map(wn).join(' ')); };

  // ---------- company names a set of pages gives away themselves ("ACME MACHINE, INC." in a title block) ----------
  function companyOf(ph) {
    if (ph.words.length > 8 || RX.own.test(ph.text)) return null;
    const ws = ph.words.map(w => up(w.t).replace(/[^A-Z0-9&]/g, ''));
    let end = ws.length; while (end > 1 && SUF.has(ws[end - 1])) end--;        // "... Brazing Co. Inc."
    if (end === ws.length) return null;                                         // the name has to close the phrase
    if (ws[end] === 'CO' && !/\./.test(ph.words[end].t)) return null;           // "CO." closing a name, not a stray CO
    let from = 0; for (let j = 0; j < end; j++) if (['OF', 'BY', 'TO', 'FROM', 'THE', 'FOR'].includes(ws[j])) from = j + 1;
    const core = ws.slice(from, end).filter(Boolean);
    if (!core.length || !ph.words.slice(from, end).every(w => /^[^a-z]/.test(w.t))) return null;   // Capitalised Words only
    if (core.every(w => STOP.has(w) || COMMON.has(w))) return null;
    return core.join('').length >= 3 && core.some(w => /[A-Z]{2}/.test(w)) ? core.join(' ') : null;
  }

  // ---------- detect: pages -> per page [{ x, y, w, h, kind, text }] ----------
  // kinds: customer, contact, notice, person, logo, path.  opts.names: the customer (PARTS folder) + anything typed
  REDACT.detect = (pages, opts) => {
    opts = opts || {};
    const lay = pages.map(layout);
    const learned = new Set();
    for (const frames of lay) for (const F of frames) for (const ph of F.phrases) { const c = companyOf(ph); if (c) { ph.company = true; learned.add(c); } }
    const keys = [];
    const addKeys = (ks) => { for (const k of ks) if (!keys.some(x => x.join(' ') === k.join(' '))) keys.push(k); };
    for (const n of opts.names || []) addKeys(keysOf(n, false));
    for (const n of learned) addKeys(keysOf(n, true));
    keys.sort((a, b) => b.length - a.length);

    const out = pages.map((page, pi) => {
      const hits = [], anchors = [], ours = [], hs = [];
      const boxOf = (F, ws) => {
        let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
        for (const w of ws) { const p = 0.18 * w.h; u0 = Math.min(u0, w.u0 - p); u1 = Math.max(u1, w.u1 + p); v0 = Math.min(v0, w.v - 0.92 * w.h); v1 = Math.max(v1, w.v + 0.3 * w.h); }
        // back from the text's own frame to the page
        const q = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]].map(([u, v]) => [u * F.c - v * F.s, u * F.s + v * F.c]);
        const xs = q.map(p => p[0]), ys = q.map(p => p[1]);
        const x = Math.min(...xs), y = Math.min(...ys);
        return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
      };
      const hit = (F, ws, kind) => { ws = ws.filter(w => !w.hit); if (!ws.length) return; for (const w of ws) w.hit = kind; hits.push(Object.assign(boxOf(F, ws), { kind, text: ws.map(w => w.t).join(' ') })); };
      const anchor = (F, ws, strong) => anchors.push(Object.assign(boxOf(F, ws), { strong }));

      for (const F of lay[pi]) {
        const P = F.phrases;
        for (const ph of P) { if (RX.own.test(ph.text)) ours.push(boxOf(F, ph.words)); for (const w of ph.words) hs.push(w.h); }
        // 1. company lines, the customer's name wherever it's written
        for (const ph of P) if (ph.company) { hit(F, ph.words, 'customer'); anchor(F, ph.words, true); }
        for (const ph of P) {
          const tk = [], at = [];
          ph.words.forEach((w, i) => { for (const t of toks(w.t)) { tk.push(t); at.push(i); } });
          for (const k of keys) {
            for (let i = 0; i + k.length <= tk.length; i++) {
              let ok = true; for (let j = 0; j < k.length; j++) if (tk[i + j] !== k[j]) { ok = false; break; }
              if (!ok) continue;
              if (ph.words.length <= 6) { hit(F, ph.words, 'customer'); anchor(F, ph.words, true); break; }
              let a = at[i], b = at[i + k.length - 1];
              while (b + 1 < ph.words.length && SUF.has(wn(ph.words[b + 1].t))) b++;
              hit(F, ph.words.slice(a, b + 1), 'customer'); anchor(F, ph.words.slice(a, b + 1), true);
            }
          }
        }
        // 2. how to reach them: e-mail, web, phone, address; and file paths (user names, server names)
        for (let i = 0; i < P.length; i++) {
          const ph = P[i], s = ph.text;
          if (RX.own.test(s)) continue;
          const whole = (kind) => { hit(F, ph.words, kind); anchor(F, ph.words, true); };
          const some = (rx, kind) => { const ws = ph.words.filter(w => rx.test(w.t)); if (ws.length) { hit(F, ws, kind); anchor(F, ws, true); } };
          if (RX.path.test(s)) some(RX.path, 'path');
          if (RX.email.test(s)) ph.words.length <= 4 ? whole('contact') : some(RX.email, 'contact');
          if (RX.url.test(s)) ph.words.length <= 4 ? whole('contact') : some(RX.url, 'contact');
          if (RX.tel.test(s) || (RX.phone.test(s) && ph.words.length <= 8)) whole('contact');
          const addr = RX.zip.test(s) || RX.zipName.test(s) || RX.cityState.test(s) || RX.pobox.test(s) || (RX.street.test(s) && ph.words.length <= 9);
          if (addr && ph.words.length <= 14) {
            whole('contact');
            // the name over a street line ("ACME TECHNOLOGIES" / "1 MAIN STREET"): no INC needed to know what it is
            if (RX.street.test(s) || RX.pobox.test(s)) for (const q of P) {
              if (q === ph || q.v >= ph.v || ph.v - q.v > 2.4 * ph.h || Math.abs(q.h - ph.h) > 0.5 * ph.h || q.words.length > 6 || RX.own.test(q.text)) continue;
              if (!(Math.abs(q.u0 - ph.u0) < 2 * ph.h || Math.abs(q.u0 + q.u1 - ph.u0 - ph.u1) < 4 * ph.h)) continue;
              if (/^\d|[/:]/.test(q.text) || labelLen(q) || !q.words.every(w => /^[^a-z]/.test(w.t)) || q.words.every(w => STOP.has(wn(w.t)))) continue;
              hit(F, q.words, 'customer'); anchor(F, q.words, true);
            }
            // the street line above a "TOWN, NJ 07000" line
            for (const q of P) if (q !== ph && q.v < ph.v && ph.v - q.v < 2.4 * ph.h && Math.abs(q.h - ph.h) < 0.2 * ph.h && (Math.abs(q.u0 - ph.u0) < 2 * ph.h || Math.abs(q.u0 + q.u1 - ph.u0 - ph.u1) < 4 * ph.h) && /^\d{1,5}\s+\S*[A-Za-z]{3}/.test(q.text) && q.words.length <= 9 && !isDate(q.words[0].t)) { hit(F, q.words, 'contact'); anchor(F, q.words, true); }
          }
        }
        // 3. the proprietary notice: the whole paragraph around a line that reads like one
        for (const seed of P) {
          if (!RX.notice.test(seed.text) || seed.inNotice) continue;
          const mem = [seed]; seed.inNotice = true;
          let u0 = seed.u0, u1 = seed.u1, top = seed.v, bot = seed.v;
          for (let grew = true, guard = 0; grew && guard < 24; guard++) {
            grew = false;
            for (const q of P) {
              if (q.inNotice || mem.length >= 16) continue;
              if (Math.abs(q.h - seed.h) > 0.18 * seed.h) continue;
              const gap = q.v < top ? top - q.v : q.v > bot ? q.v - bot : 0;
              if (gap === 0 ? !(q.v === top || q.v === bot) : gap > 1.7 * seed.h) continue;
              const ov = Math.min(q.u1, u1) - Math.max(q.u0, u0);
              if (ov < 0.5 * (q.u1 - q.u0)) continue;
              if (RX.noticeStop.test(q.text) || labelLen(q) === q.words.length) continue;
              if (q.words.length < 2 && !RX.notice.test(q.text) && !q.words[0].hit) continue;
              q.inNotice = true; mem.push(q); grew = true;
              u0 = Math.min(u0, q.u0); u1 = Math.max(u1, q.u1); top = Math.min(top, q.v); bot = Math.max(bot, q.v);
            }
          }
          if (mem.some(q => RX.own.test(q.text))) continue;          // Badger's own notice stays
          // one block for the paragraph
          const all = []; for (const q of mem) all.push(...q.words);
          anchor(F, all, true); for (const w of all) w.hit = w.hit || 'notice';
          hits.push(Object.assign(boxOf(F, all), { kind: 'notice', text: mem.slice().sort((p, q) => p.v - q.v).map(q => q.text).join(' ').slice(0, 160) }));
        }
        // 4. people: what sits beside or under DRAWN / CHECKED / APPROVED / BY ...
        for (const L of P) {
          const n = labelLen(L);
          const pure = n === L.words.length || slashLabel(L);
          if (!n && !pure) continue;
          anchor(F, L.words, false);
          if (!pure) {      // "DRAWN BY: MTB 8/18/2021" in one run
            const rest = L.words.slice(n);
            if (rest.length > 4) continue;
            const got = [];
            for (const w of rest) { if (personWord(w.t, rest.length === 1 || got.length === 0 && !/\.$/.test(w.t))) got.push(w); else if (got.length || !/^[:.\-]+$/.test(w.t)) break; if (got.length >= 3) break; }
            if (got.length) hit(F, got, 'person');
            continue;
          }
          // to the right, same line
          let best = null;
          for (const q of P) {
            if (q === L || Math.abs(q.v - L.v) > 0.6 * L.h || q.u0 < L.u1 - 0.2 * L.h) continue;
            const gap = q.u0 - L.u1;
            if (gap > Math.min(14 * L.h, 160)) continue;
            if (!best || q.u0 < best.u0) best = q;
          }
          if (best && isPerson(best) && !labelLen(best)) { hit(F, personRun(best), 'person'); continue; }
          // underneath, and on down the column (revision tables)
          let from = L.v, hh = L.h, first = true;
          for (let guard = 0; guard < 40; guard++) {
            let nx = null;
            for (const q of P) {
              const dv = q.v - from;
              if (q === L || dv < 0.5 * hh || dv > (first ? 4.5 : 5.5) * hh) continue;
              if (Math.min(q.u1, L.u1 + L.h) - Math.max(q.u0, L.u0 - L.h) <= 0 || q.u0 < L.u0 - 2.5 * L.h) continue;
              if (!nx || q.v < nx.v) nx = q;
            }
            if (!nx || !isPerson(nx) || labelLen(nx)) break;
            hit(F, personRun(nx), 'person');
            from = nx.v; hh = Math.max(L.h, nx.h); first = false;
          }
        }
      }

      // 5. logos: a small picture, or a knot of filled curves, next to something found above
      const area = page.w * page.h;
      const dist = (a, b) => Math.hypot(Math.max(0, a.x - (b.x + b.w), b.x - (a.x + a.w)), Math.max(0, a.y - (b.y + b.h), b.y - (a.y + a.h)));
      const near = (r, strongD, weakD) => anchors.some(a => dist(r, a) <= (a.strong ? strongD : weakD));
      const own = (r) => ours.some(a => dist(r, a) <= 60);      // Badger's own logo, on Badger's own drawings, stays
      hs.sort((a, b) => a - b); const medH = hs.length ? hs[hs.length >> 1] : 8;
      for (const b of page.imgs) {
        const r = { x: b[0], y: b[1], w: b[2] - b[0], h: b[3] - b[1] };
        if (r.w < 6 || r.h < 6 || r.w * r.h > 0.08 * area) continue;
        if (near(r, 110, 110) && !own(r)) hits.push(Object.assign(r, { kind: 'logo', text: 'picture' }));
      }
      if (anchors.length && page.fills.length && page.fills.length < 4000) {
        const fs = page.fills.map(f => ({ x: f.b[0], y: f.b[1], w: f.b[2] - f.b[0], h: f.b[3] - f.b[1], n: f.n, curves: f.curves }))
          .filter(r => r.w * r.h < 0.05 * area && near(r, 130, 50));
        const par = fs.map((_, i) => i), find = (i) => { while (par[i] !== i) i = par[i] = par[par[i]]; return i; };
        for (let i = 0; i < fs.length; i++) for (let j = i + 1; j < fs.length; j++) if (dist(fs[i], fs[j]) <= 6) par[find(i)] = find(j);
        const cl = new Map();
        fs.forEach((r, i) => { const k = find(i); const c = cl.get(k) || { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, n: 0, curves: 0 }; c.x0 = Math.min(c.x0, r.x); c.y0 = Math.min(c.y0, r.y); c.x1 = Math.max(c.x1, r.x + r.w); c.y1 = Math.max(c.y1, r.y + r.h); c.n += r.n; c.curves += r.curves; cl.set(k, c); });
        for (const c of cl.values()) {
          const r = { x: c.x0, y: c.y0, w: c.x1 - c.x0, h: c.y1 - c.y0 };
          if (!(c.curves >= 6 || c.n >= 24) || r.w * r.h > 0.05 * area || r.w < 8 || r.h < 8 || own(r)) continue;
          // lettering drawn as outlines looks the same to this rule: a logo stands taller than the text around it
          if (r.h < 1.8 * medH || r.w < 3 * medH) continue;
          // not a logo if live text that's staying sits inside it (a shaded table, a filled view)
          let kept = 0;
          for (const F of lay[pi]) for (const ph of F.phrases) for (const w of ph.words) if (!w.hit) { const wb = boxOf(F, [w]); if (wb.x > r.x && wb.y > r.y && wb.x + wb.w < r.x + r.w && wb.y + wb.h < r.y + r.h) kept++; }
          if (kept > 1) continue;
          hits.push(Object.assign(r, { kind: 'logo', text: 'artwork' }));
        }
      }
      // a little margin, kept on the page
      return hits.map(b => {
        const x = Math.max(0, b.x - 1.5), y = Math.max(0, b.y - 1.5);
        return { x, y, w: Math.min(page.w, b.x + b.w + 1.5) - x, h: Math.min(page.h, b.y + b.h + 1.5) - y, kind: b.kind, text: b.text };
      }).filter(b => b.w > 0 && b.h > 0);
    });
    return { pages: out, names: [...learned], hasText: pages.map(p => p.items.length > 0) };
  };

  // ---------- writing the result: one flat picture per page ----------
  // pages: [{ w, h (points), pw, ph (pixels), gray (bool), z: deflated samples (pw*ph*1 gray or *3 RGB) } | { ..., gray: false, jpeg: Uint8Array }]
  // REDACT.pack(imageData) makes one from a canvas's pixels (gray when the page has no colour).
  async function deflate(u8) {
    const cs = new CompressionStream('deflate');
    const w = cs.writable.getWriter(); w.write(u8); w.close();
    return new Uint8Array(await new Response(cs.readable).arrayBuffer());
  }
  REDACT.deflate = deflate;
  REDACT.pack = async (img) => {
    const d = img.data, n = img.width * img.height;
    let gray = true;
    for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - d[i + 1]) > 6 || Math.abs(d[i + 1] - d[i + 2]) > 6) { gray = false; break; }
    const raw = new Uint8Array(gray ? n : n * 3);
    if (gray) for (let i = 0, j = 0; j < n; i += 4, j++) raw[j] = d[i + 1];
    else for (let i = 0, j = 0; i < d.length; i += 4) { raw[j++] = d[i]; raw[j++] = d[i + 1]; raw[j++] = d[i + 2]; }
    return { pw: img.width, ph: img.height, gray, z: await deflate(raw) };
  };
  REDACT.writePdf = (pages) => {
    const enc = new TextEncoder(), parts = [], offs = [];
    let len = 0;
    const push = (x) => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); len += b.length; };
    const obj = (n, body, stream) => {
      offs[n] = len;
      push(`${n} 0 obj\n${body}`);
      if (stream) { push('\nstream\n'); push(stream); push('\nendstream'); }
      push('\nendobj\n');
    };
    const f = (v) => String(+v.toFixed(3));
    push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    const N = pages.length;                      // 1 catalog, 2 pages, 3 info, then page / content / image per page
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, `<< /Type /Pages /Count ${N} /Kids [${pages.map((_, i) => `${4 + i * 3} 0 R`).join(' ')}] >>`);
    obj(3, '<< /Producer (Badger File Viewer) >>');
    for (let i = 0; i < N; i++) {
      const p = pages[i], a = 4 + i * 3;
      obj(a, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(p.w)} ${f(p.h)}] /Resources << /XObject << /Im0 ${a + 2} 0 R >> >> /Contents ${a + 1} 0 R >>`);
      const c = enc.encode(`q ${f(p.w)} 0 0 ${f(p.h)} 0 0 cm /Im0 Do Q`);
      obj(a + 1, `<< /Length ${c.length} >>`, c);
      const head = `<< /Type /XObject /Subtype /Image /Width ${p.pw} /Height ${p.ph} /ColorSpace /${p.gray ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8`;
      if (p.jpeg) obj(a + 2, `${head} /Filter /DCTDecode /Length ${p.jpeg.length} >>`, p.jpeg);
      else obj(a + 2, `${head} /Filter /FlateDecode /Length ${p.z.length} >>`, p.z);
    }
    const xref = len, n = 4 + N * 3;
    push(`xref\n0 ${n}\n0000000000 65535 f \n`);
    for (let i = 1; i < n; i++) push(String(offs[i]).padStart(10, '0') + ' 00000 n \n');
    push(`trailer\n<< /Size ${n} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    const out = new Uint8Array(len); let o = 0;
    for (const b of parts) { out.set(b, o); o += b.length; }
    return out;
  };

  root.REDACT = REDACT;
  if (typeof module !== 'undefined') module.exports = REDACT;
})(typeof window !== 'undefined' ? window : globalThis);
