/* ════════════════════════════════════════════════════════════════════════════
   qrfattura.js — 104.8 (7.12.2026) — LA SEZIONE PAGAMENTO QR FATTA DALL'APP

   Decisione di Umberto (27.11 e 7.12.2026, punto 1 delle aggiunte): il QR di
   pagamento lo fa l'app, in fondo alla fattura. Prima lo faceva a mano sul
   portale UBS e lo caricava come «🏦 Polizza QR della banca» (che resta come
   riserva fino al 7.3.2027, vedi POLIZZA_RISERVA_FINO in app.js).

   Regole: SIX, «Swiss Implementation Guidelines for the QR-bill» v2.x
   (versione 0200, codifica 1 = UTF-8, indirizzi strutturati «S», QR con
   correzione d'errore M, al massimo versione 25 = 997 caratteri, croce
   svizzera 7 × 7 mm al centro del QR di 46 × 46 mm, sezione 210 × 105 mm).
   Riferimento: «RF» ISO 11649 costruito dal numero della fattura (con l'IBAN
   normale, mai il QR-IBAN).

   NESSUNA LIBRERIA DA INTERNET. Il codificatore QR e il lettore sono scritti
   qui (ISO/IEC 18004), cosi' la stampa non dipende da un CDN proprio quando
   serve. Il lettore e' scritto in modo indipendente dal codificatore (tabelle
   di logaritmi invece della moltiplicazione bit per bit, maschera delle zone
   fisse ricostruita da capo): rilegge i PIXEL del QR disegnato, croce svizzera
   compresa, e corregge gli errori con Reed-Solomon come un telefono.

   Tutto e' puro (niente DOM, niente rete): si prova in node.
   ════════════════════════════════════════════════════════════════════════════ */
;(function (radice) {
  'use strict'

  // ── Tabelle ISO/IEC 18004 (indice = versione; [0] non usato) ───────────────
  // Codewords di correzione per blocco e numero di blocchi, livello M.
  var ECC_PER_BLOCCO_M = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
    26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28]
  var BLOCCHI_M = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
    17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49]
  var VERSIONE_MAX_SIX = 25          // SIX: al massimo versione 25 (997 caratteri)
  var CARATTERI_MAX_SIX = 997

  // Quanti moduli di dati (dati + correzione) ha una versione.
  function moduliDati(ver) {
    var r = (16 * ver + 128) * ver + 64
    if (ver >= 2) {
      var na = Math.floor(ver / 7) + 2
      r -= (25 * na - 10) * na - 55
      if (ver >= 7) r -= 36
    }
    return r
  }
  function codewordsDati(ver) {   // solo dati, livello M
    return Math.floor(moduliDati(ver) / 8) - ECC_PER_BLOCCO_M[ver] * BLOCCHI_M[ver]
  }
  function posizioniAllineamento(ver) {
    if (ver === 1) return []
    var lato = ver * 4 + 17
    var na = Math.floor(ver / 7) + 2
    var passo = (ver === 32) ? 26 : Math.ceil((ver * 4 + 4) / (na * 2 - 2)) * 2
    var r = [6]
    for (var pos = lato - 7; r.length < na; pos -= passo) r.splice(1, 0, pos)
    return r
  }

  // ── Galois GF(256), polinomio 0x11D — versione «bit per bit» (codifica) ────
  function gfMulBit(x, y) {
    var z = 0
    for (var i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11D)
      z ^= ((y >>> i) & 1) * x
    }
    return z & 0xFF
  }
  function rsDivisore(grado) {
    var r = []
    for (var i = 0; i < grado - 1; i++) r.push(0)
    r.push(1)
    var radice = 1
    for (var k = 0; k < grado; k++) {
      for (var j = 0; j < r.length; j++) {
        r[j] = gfMulBit(r[j], radice)
        if (j + 1 < r.length) r[j] ^= r[j + 1]
      }
      radice = gfMulBit(radice, 0x02)
    }
    return r
  }
  function rsResto(dati, divisore) {
    var r = divisore.map(function () { return 0 })
    for (var i = 0; i < dati.length; i++) {
      var f = dati[i] ^ r.shift()
      r.push(0)
      for (var j = 0; j < divisore.length; j++) r[j] ^= gfMulBit(divisore[j], f)
    }
    return r
  }

  // ── Testo → byte UTF-8 ────────────────────────────────────────────────────
  function utf8(s) {
    var out = []
    s = String(s)
    for (var i = 0; i < s.length; i++) {
      var c = s.codePointAt(i)
      if (c > 0xFFFF) i++
      if (c < 0x80) out.push(c)
      else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 63))
      else if (c < 0x10000) out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
      else out.push(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    }
    return out
  }
  function daUtf8(b) {
    var s = '', i = 0
    while (i < b.length) {
      var c = b[i++], n = 0, cp
      if (c < 0x80) { cp = c } else if ((c & 0xE0) === 0xC0) { cp = c & 31; n = 1 } else if ((c & 0xF0) === 0xE0) { cp = c & 15; n = 2 } else if ((c & 0xF8) === 0xF0) { cp = c & 7; n = 3 } else throw new Error('UTF-8 non valido')
      for (var k = 0; k < n; k++) {
        if (i >= b.length || (b[i] & 0xC0) !== 0x80) throw new Error('UTF-8 non valido')
        cp = (cp << 6) | (b[i++] & 63)
      }
      s += String.fromCodePoint(cp)
    }
    return s
  }

  // ── Bit di formato e di versione ──────────────────────────────────────────
  function bitsFormato(maschera) {   // livello M = 00
    var dati = (0 << 3) | maschera
    var rem = dati
    for (var i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    return ((dati << 10) | rem) ^ 0x5412
  }
  function bitsVersione(ver) {
    var rem = ver
    for (var i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25)
    return (ver << 12) | rem
  }
  function bit(x, i) { return ((x >>> i) & 1) !== 0 }

  // ── CODIFICA ──────────────────────────────────────────────────────────────
  // byte → { versione, lato, moduli[y][x] (true = nero), maschera }
  function codifica(bytes, verMax) {
    verMax = verMax || VERSIONE_MAX_SIX
    var ver, capBit
    for (ver = 1; ver <= verMax; ver++) {
      capBit = codewordsDati(ver) * 8
      var usati = 4 + (ver <= 9 ? 8 : 16) + bytes.length * 8
      if (usati <= capBit) break
    }
    if (ver > verMax) throw new Error('Testo troppo lungo per un QR versione ' + verMax)
    // Flusso di bit: modo byte (0100), lunghezza, dati, terminatore, riempimento.
    var bb = []
    function aggiungi(val, n) { for (var i = n - 1; i >= 0; i--) bb.push((val >>> i) & 1) }
    aggiungi(4, 4)
    aggiungi(bytes.length, ver <= 9 ? 8 : 16)
    bytes.forEach(function (b) { aggiungi(b, 8) })
    aggiungi(0, Math.min(4, capBit - bb.length))
    aggiungi(0, (8 - bb.length % 8) % 8)
    for (var pad = 0xEC; bb.length < capBit; pad ^= 0xEC ^ 0x11) aggiungi(pad, 8)
    var dati = []
    for (var i = 0; i < bb.length; i += 8) {
      var v = 0
      for (var k = 0; k < 8; k++) v = (v << 1) | bb[i + k]
      dati.push(v)
    }
    // Blocchi, correzione, intreccio.
    var nb = BLOCCHI_M[ver], ecl = ECC_PER_BLOCCO_M[ver]
    var grezzi = Math.floor(moduliDati(ver) / 8)
    var corti = nb - grezzi % nb
    var lungCorto = Math.floor(grezzi / nb)
    var blocchi = [], div = rsDivisore(ecl)
    for (var b = 0, pos = 0; b < nb; b++) {
      var d = dati.slice(pos, pos + lungCorto - ecl + (b < corti ? 0 : 1))
      pos += d.length
      var e = rsResto(d, div)
      if (b < corti) d.push(0)   // segnaposto, saltato nell'intreccio
      blocchi.push(d.concat(e))
    }
    var finale = []
    for (var c = 0; c < blocchi[0].length; c++) {
      for (var j = 0; j < blocchi.length; j++) {
        if (c !== lungCorto - ecl || j >= corti) finale.push(blocchi[j][c])
      }
    }
    // Matrice.
    var lato = ver * 4 + 17
    var mod = [], fun = []
    for (var y = 0; y < lato; y++) { mod.push(new Array(lato).fill(false)); fun.push(new Array(lato).fill(false)) }
    function setF(x, y, nero) { mod[y][x] = nero; fun[y][x] = true }
    for (var t = 0; t < lato; t++) { setF(6, t, t % 2 === 0); setF(t, 6, t % 2 === 0) }
    function finder(cx, cy) {
      for (var dy = -4; dy <= 4; dy++) for (var dx = -4; dx <= 4; dx++) {
        var dist = Math.max(Math.abs(dx), Math.abs(dy)), xx = cx + dx, yy = cy + dy
        if (xx >= 0 && xx < lato && yy >= 0 && yy < lato) setF(xx, yy, dist !== 2 && dist !== 4)
      }
    }
    finder(3, 3); finder(lato - 4, 3); finder(3, lato - 4)
    var al = posizioniAllineamento(ver), na = al.length
    for (var ai = 0; ai < na; ai++) for (var aj = 0; aj < na; aj++) {
      if ((ai === 0 && aj === 0) || (ai === 0 && aj === na - 1) || (ai === na - 1 && aj === 0)) continue
      for (var ddy = -2; ddy <= 2; ddy++) for (var ddx = -2; ddx <= 2; ddx++) {
        setF(al[ai] + ddx, al[aj] + ddy, Math.max(Math.abs(ddx), Math.abs(ddy)) !== 1)
      }
    }
    function disegnaFormato(mask) {
      var bits = bitsFormato(mask)
      for (var i = 0; i <= 5; i++) setF(8, i, bit(bits, i))
      setF(8, 7, bit(bits, 6)); setF(8, 8, bit(bits, 7)); setF(7, 8, bit(bits, 8))
      for (i = 9; i < 15; i++) setF(14 - i, 8, bit(bits, i))
      for (i = 0; i < 8; i++) setF(lato - 1 - i, 8, bit(bits, i))
      for (i = 8; i < 15; i++) setF(8, lato - 15 + i, bit(bits, i))
      setF(8, lato - 8, true)
    }
    disegnaFormato(0)
    if (ver >= 7) {
      var vb = bitsVersione(ver)
      for (var q = 0; q < 18; q++) {
        var aa = lato - 11 + q % 3, bq = Math.floor(q / 3)
        setF(aa, bq, bit(vb, q)); setF(bq, aa, bit(vb, q))
      }
    }
    // Dati a zig-zag.
    var ib = 0
    for (var destra = lato - 1; destra >= 1; destra -= 2) {
      if (destra === 6) destra = 5
      for (var vert = 0; vert < lato; vert++) {
        for (var jj = 0; jj < 2; jj++) {
          var xx = destra - jj, su = ((destra + 1) & 2) === 0
          var yy = su ? lato - 1 - vert : vert
          if (!fun[yy][xx] && ib < finale.length * 8) {
            mod[yy][xx] = bit(finale[ib >>> 3], 7 - (ib & 7)); ib++
          }
        }
      }
    }
    // Maschera: la migliore delle 8.
    var migliore = -1, punti = Infinity
    for (var m = 0; m < 8; m++) {
      applicaMaschera(mod, fun, m, lato); disegnaFormato(m)
      var p = penalita(mod, lato)
      if (p < punti) { punti = p; migliore = m }
      applicaMaschera(mod, fun, m, lato)
    }
    applicaMaschera(mod, fun, migliore, lato); disegnaFormato(migliore)
    return { versione: ver, lato: lato, moduli: mod, maschera: migliore }
  }
  function condMaschera(m, x, y) {
    switch (m) {
      case 0: return (x + y) % 2 === 0
      case 1: return y % 2 === 0
      case 2: return x % 3 === 0
      case 3: return (x + y) % 3 === 0
      case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0
      case 5: return (x * y) % 2 + (x * y) % 3 === 0
      case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0
      case 7: return ((x + y) % 2 + (x * y) % 3) % 2 === 0
    }
    return false
  }
  function applicaMaschera(mod, fun, m, lato) {
    for (var y = 0; y < lato; y++) for (var x = 0; x < lato; x++) {
      if (!fun[y][x] && condMaschera(m, x, y)) mod[y][x] = !mod[y][x]
    }
  }
  function penalita(mod, lato) {
    var p = 0, scuri = 0
    function righe(get) {
      for (var a = 0; a < lato; a++) {
        var run = 1, s = ''
        for (var b = 0; b < lato; b++) {
          var v = get(a, b); s += v ? '1' : '0'
          if (b > 0) {
            if (v === get(a, b - 1)) { run++; if (run === 5) p += 3; else if (run > 5) p += 1 } else run = 1
          }
        }
        var pat = ['00001011101', '10111010000'], k
        for (var z = 0; z < 2; z++) { k = -1; while ((k = s.indexOf(pat[z], k + 1)) !== -1) p += 40 }
      }
    }
    righe(function (y, x) { return mod[y][x] })
    righe(function (x, y) { return mod[y][x] })
    for (var y = 0; y < lato; y++) for (var x = 0; x < lato; x++) {
      if (mod[y][x]) scuri++
      if (y < lato - 1 && x < lato - 1) {
        var c = mod[y][x]
        if (c === mod[y][x + 1] && c === mod[y + 1][x] && c === mod[y + 1][x + 1]) p += 3
      }
    }
    var tot = lato * lato
    p += Math.floor(Math.abs(scuri * 20 - tot * 10) / tot) * 10
    return p
  }

  // ══ LETTURA (indipendente dalla codifica) ════════════════════════════════
  // GF(256) con tabelle di logaritmi.
  var EXP = new Array(512), LOG = new Array(256)
  ;(function () {
    var x = 1
    for (var i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11D }
    for (i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
  })()
  function gm(a, b) { return (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]] }
  function gd(a, b) { if (b === 0) throw new Error('divisione per zero'); return a === 0 ? 0 : EXP[(LOG[a] + 255 - LOG[b]) % 255] }
  // Polinomi come array di coefficienti, indice = grado.
  function pVal(p, x) { var r = 0; for (var i = p.length - 1; i >= 0; i--) r = gm(r, x) ^ p[i]; return r }

  // Corregge un blocco (codeword dal piu' alto grado). Torna { dati, errori } o lancia.
  function rsCorreggi(cw, necc) {
    var n = cw.length
    // r(x) = sum cw[i] x^(n-1-i). Sindromi S_j = r(α^j), j = 0..necc-1.
    var S = [], tuttiZero = true
    for (var j = 0; j < necc; j++) {
      var s = 0
      for (var i = 0; i < n; i++) s = gm(s, EXP[j]) ^ cw[i]
      S.push(s); if (s) tuttiZero = false
    }
    if (tuttiZero) return { dati: cw.slice(0, n - necc), errori: 0 }
    // Berlekamp-Massey: Λ(x).
    var L = 0, m = 1, b = 1, C = [1], B = [1]
    for (var k = 0; k < necc; k++) {
      var d = S[k]
      for (var q = 1; q <= L; q++) d ^= gm(C[q] || 0, S[k - q])
      if (d === 0) { m++; continue }
      var T = C.slice(), coef = gd(d, b)
      var lung = Math.max(C.length, B.length + m)
      for (var z = C.length; z < lung; z++) C.push(0)
      for (z = 0; z < B.length; z++) C[z + m] ^= gm(coef, B[z])
      if (2 * L <= k) { L = k + 1 - L; B = T; b = d; m = 1 } else m++
    }
    // Chien: posizioni (potenza p ↔ indice n-1-p).
    var pos = []
    for (var pw = 0; pw < n; pw++) {
      if (pVal(C, EXP[(255 - pw) % 255]) === 0) pos.push(pw)
    }
    if (pos.length !== L || L * 2 > necc) throw new Error('troppi errori nel blocco')
    // Forney (radice iniziale α^0): Ω = S·Λ mod x^necc ; e = Ω(X⁻¹) / Π_{j≠k}(1 + X_j X_k⁻¹).
    var Om = new Array(necc).fill(0)
    for (var a1 = 0; a1 < necc; a1++) for (var a2 = 0; a2 < C.length && a1 + a2 < necc; a2++) Om[a1 + a2] ^= gm(S[a1], C[a2])
    var out = cw.slice()
    for (var e = 0; e < pos.length; e++) {
      var Xi = EXP[pos[e]], XiInv = EXP[(255 - pos[e]) % 255]
      var den = 1
      for (var f = 0; f < pos.length; f++) if (f !== e) den = gm(den, 1 ^ gm(EXP[pos[f]], XiInv))
      var mag = gd(pVal(Om, XiInv), den)
      out[n - 1 - pos[e]] ^= mag
      void Xi
    }
    // Controllo: dopo la correzione le sindromi sono zero.
    for (j = 0; j < necc; j++) {
      var s2 = 0
      for (i = 0; i < n; i++) s2 = gm(s2, EXP[j]) ^ out[i]
      if (s2) throw new Error('correzione non riuscita')
    }
    return { dati: out.slice(0, n - necc), errori: pos.length }
  }

  // I 32 formati validi (livello, maschera) per il confronto «piu' vicino».
  function formatiValidi() {
    var r = []
    for (var lv = 0; lv < 4; lv++) for (var mk = 0; mk < 8; mk++) {
      var d = (lv << 3) | mk, rem = d
      for (var i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
      r.push({ bits: ((d << 10) | rem) ^ 0x5412, livello: lv, maschera: mk })
    }
    return r
  }
  function contaBit(x) { var c = 0; while (x) { c += x & 1; x >>>= 1 } return c }

  // Le zone fisse, ricostruite qui da capo (non quelle della codifica).
  function zoneFisse(ver) {
    var n = ver * 4 + 17, z = []
    for (var y = 0; y < n; y++) z.push(new Array(n).fill(false))
    function rett(x0, y0, w, h) { for (var y = y0; y < y0 + h; y++) for (var x = x0; x < x0 + w; x++) if (x >= 0 && y >= 0 && x < n && y < n) z[y][x] = true }
    rett(0, 0, 9, 9); rett(n - 8, 0, 8, 9); rett(0, n - 8, 9, 8)   // occhi + separatori + formato
    rett(6, 0, 1, n); rett(0, 6, n, 1)                               // temporizzazione
    if (ver >= 7) { rett(n - 11, 0, 3, 6); rett(0, n - 11, 6, 3) }   // versione
    var c = [6]
    if (ver >= 2) {
      var quanti = Math.floor(ver / 7) + 2, ultimo = n - 7
      var passo = ver === 32 ? 26 : Math.ceil((ultimo - 6) / (quanti - 1) / 2) * 2
      var tmp = []
      for (var k = 0; k < quanti - 1; k++) tmp.unshift(ultimo - k * passo)
      c = c.concat(tmp)
    } else c = []
    for (var i = 0; i < c.length; i++) for (var j = 0; j < c.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === c.length - 1) || (i === c.length - 1 && j === 0)) continue
      rett(c[i] - 2, c[j] - 2, 5, 5)
    }
    return z
  }

  // Legge un'immagine { width, height, data (RGBA) } con UN QR e il suo bordo bianco.
  // Torna { testo, versione, maschera, errori } oppure lancia un Error con le parole.
  function leggiImmagine(img) {
    var W = img.width, H = img.height, px = img.data
    function nero(x, y) {
      x = Math.floor(x); y = Math.floor(y)
      if (x < 0 || y < 0 || x >= W || y >= H) return false
      var o = (y * W + x) * 4
      var lum = 0.299 * px[o] + 0.587 * px[o + 1] + 0.114 * px[o + 2]
      if (px[o + 3] < 128) return false
      return lum < 128
    }
    // Il riquadro del QR: il primo e l'ultimo pixel nero.
    var x0 = W, y0 = H, x1 = -1, y1 = -1
    for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) if (nero(x, y)) {
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y
    }
    if (x1 < 0) throw new Error('nell’immagine non c’è nessun QR')
    // Larghezza di un modulo: la prima riga nera dell'occhio in alto a sinistra e' lunga 7 moduli.
    var corsa = 0
    while (nero(x0 + corsa, y0 + 1)) corsa++
    // ...e anche quella dell'occhio in alto a destra (letta da destra): la media sbaglia meno.
    var corsa2 = 0
    while (nero(x1 - corsa2, y0 + 1)) corsa2++
    var mod = (corsa + corsa2) / 14
    var stima = (x1 - x0 + 1) / mod
    var ver = Math.round((stima - 17) / 4)
    // Le misure valide sono 21, 25, 29 …: si prende la piu' vicina, ma solo se e' davvero vicina.
    if (ver < 1 || ver > 40 || Math.abs(stima - (ver * 4 + 17)) > 1.5) throw new Error('misura del QR non riconosciuta (' + Math.round(stima) + ' moduli)')
    var lato = ver * 4 + 17
    var passo = (x1 - x0 + 1) / lato, passoY = (y1 - y0 + 1) / lato
    var M = []
    for (var r = 0; r < lato; r++) {
      var riga = []
      for (var c = 0; c < lato; c++) riga.push(nero(x0 + (c + 0.5) * passo, y0 + (r + 0.5) * passoY))
      M.push(riga)
    }
    // Formato: le due copie, si prende la piu' vicina a uno dei 32 validi.
    var f1 = 0, f2 = 0, i
    var seq1 = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]]
    for (i = 0; i < 15; i++) if (M[seq1[i][1]][seq1[i][0]]) f1 |= (1 << i)
    for (i = 0; i < 8; i++) if (M[8][lato - 1 - i]) f2 |= (1 << i)
    for (i = 8; i < 15; i++) if (M[lato - 15 + i][8]) f2 |= (1 << i)
    var best = null, bd = 99
    formatiValidi().forEach(function (fv) {
      var d = Math.min(contaBit(fv.bits ^ f1), contaBit(fv.bits ^ f2))
      if (d < bd) { bd = d; best = fv }
    })
    if (!best || bd > 3) throw new Error('formato del QR illeggibile')
    if (best.livello !== 0) throw new Error('il QR non ha la correzione d’errore M richiesta dalle regole SIX')
    var zf = zoneFisse(ver)
    // Bit dei dati, a zig-zag, senza maschera.
    var bitsLetti = []
    for (var destra = lato - 1; destra >= 1; destra -= 2) {
      if (destra === 6) destra = 5
      var su = ((destra + 1) & 2) === 0
      for (var v = 0; v < lato; v++) {
        var yy = su ? lato - 1 - v : v
        for (var j = 0; j < 2; j++) {
          var xx = destra - j
          if (zf[yy][xx]) continue
          var b = M[yy][xx]
          if (condMascheraL(best.maschera, xx, yy)) b = !b
          bitsLetti.push(b ? 1 : 0)
        }
      }
    }
    var tot = Math.floor(moduliDati(ver) / 8)
    var cws = []
    for (i = 0; i < tot; i++) { var val = 0; for (var k = 0; k < 8; k++) val = (val << 1) | bitsLetti[i * 8 + k]; cws.push(val) }
    // Blocchi.
    var nb = BLOCCHI_M[ver], ecl = ECC_PER_BLOCCO_M[ver]
    var corti = nb - tot % nb, lc = Math.floor(tot / nb)
    var blocchi = []
    for (i = 0; i < nb; i++) blocchi.push([])
    var p = 0, datiCorto = lc - ecl
    for (var col = 0; col < datiCorto + 1; col++) for (var bl = 0; bl < nb; bl++) {
      if (col === datiCorto && bl < corti) continue
      blocchi[bl].push(cws[p++])
    }
    for (col = 0; col < ecl; col++) for (bl = 0; bl < nb; bl++) blocchi[bl].push(cws[p++])
    var dati = [], errori = 0
    for (bl = 0; bl < nb; bl++) {
      var rc = rsCorreggi(blocchi[bl], ecl)
      errori += rc.errori
      dati = dati.concat(rc.dati)
    }
    // Segmenti: solo modo byte (e un ECI eventuale si salta).
    var pb = 0
    function leggiBit(n) { var v = 0; for (var q = 0; q < n; q++) { v = (v << 1) | ((dati[(pb >> 3)] >> (7 - (pb & 7))) & 1); pb++ } return v }
    var byteTot = []
    while (pb + 4 <= dati.length * 8) {
      var modo = leggiBit(4)
      if (modo === 0) break
      if (modo === 7) { leggiBit(8); continue }
      if (modo !== 4) throw new Error('il QR usa un modo di scrittura non previsto (' + modo + ')')
      var quanti = leggiBit(ver <= 9 ? 8 : 16)
      for (var q2 = 0; q2 < quanti; q2++) byteTot.push(leggiBit(8))
    }
    return { testo: daUtf8(byteTot), versione: ver, maschera: best.maschera, errori: errori }
  }
  function condMascheraL(m, x, y) {   // scritta di nuovo (riga, colonna) per non dipendere dalla codifica
    var i = y, j = x
    return [
      (i + j) % 2 === 0, i % 2 === 0, j % 3 === 0, (i + j) % 3 === 0,
      (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0, ((i * j) % 2) + ((i * j) % 3) === 0,
      (((i * j) % 2) + ((i * j) % 3)) % 2 === 0, (((i + j) % 2) + ((i * j) % 3)) % 2 === 0
    ][m]
  }

  // ══ RIFERIMENTO RF (ISO 11649) ═══════════════════════════════════════════
  function mod97(s) {   // s: cifre e lettere maiuscole; lettera A=10 … Z=35
    var r = 0
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i), v = (ch >= 'A' && ch <= 'Z') ? String(ch.charCodeAt(0) - 55) : ch
      for (var k = 0; k < v.length; k++) r = (r * 10 + Number(v.charAt(k))) % 97
    }
    return r
  }
  // Dal numero della fattura («2026-12-014») al riferimento «RF..202612014».
  function rfDaNumero(numero) {
    var base = String(numero == null ? '' : numero).toUpperCase().replace(/[^A-Z0-9]/g, '')
    if (!base) throw new Error('la fattura non ha ancora un numero')
    if (base.length > 21) throw new Error('il numero della fattura è troppo lungo per il riferimento RF (al massimo 21 lettere e cifre)')
    var cd = 98 - mod97(base + 'RF00')
    return 'RF' + (cd < 10 ? '0' : '') + cd + base
  }
  function rfValido(rf) {
    var s = String(rf || '').toUpperCase().replace(/\s+/g, '')
    if (!/^RF\d{2}[A-Z0-9]{1,21}$/.test(s)) return false
    return mod97(s.slice(4) + s.slice(0, 4)) === 1
  }
  function aGruppi(s) { return String(s || '').replace(/\s+/g, '').replace(/(.{4})/g, '$1 ').trim() }

  // ══ IBAN ══════════════════════════════════════════════════════════════════
  function ibanNudoQ(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '') }
  function eQrIbanQ(iban) {
    var s = ibanNudoQ(iban)
    if (!/^(CH|LI)\d{7}[A-Z0-9]{12}$/.test(s)) return false
    var iid = Number(s.slice(4, 9))
    return iid >= 30000 && iid <= 31999
  }
  // { ok, motivo } — motivo in parole per Umberto.
  function controllaIbanQr(iban) {
    var s = ibanNudoQ(iban)
    if (!s) return { ok: false, motivo: 'la fattura non ha un IBAN' }
    if (!/^(CH|LI)/.test(s)) return { ok: false, motivo: 'l’IBAN ' + aGruppi(s) + ' non è svizzero (CH) né del Liechtenstein (LI): il QR svizzero vale solo per questi' }
    if (s.length !== 21 || !/^(CH|LI)\d{7}[A-Z0-9]{12}$/.test(s)) return { ok: false, motivo: 'l’IBAN ' + aGruppi(s) + ' non ha 21 caratteri (CH + 19)' }
    if (mod97(s.slice(4) + s.slice(0, 4)) !== 1) return { ok: false, motivo: 'la cifra di controllo dell’IBAN ' + aGruppi(s) + ' non torna: c’è un errore di battitura' }
    if (eQrIbanQ(s)) return { ok: false, motivo: 'l’IBAN ' + aGruppi(s) + ' è un QR-IBAN: con il riferimento RF va l’IBAN normale del conto' }
    return { ok: true, iban: s }
  }

  // ══ I DATI DEL QR (SIX, «Swiss Payments Code» versione 0200) ══════════════
  // Indirizzo strutturato «S»: nome, via, numero civico, NPA, località, paese.
  // Da un testo libero di 2 righe («Via Roma 5» / «6500 Bellinzona»).
  function indirizzoStrutturato(nome, testo, paese) {
    var righe = String(testo == null ? '' : testo).split(/\r?\n|,/).map(function (r) { return r.replace(/\s+/g, ' ').trim() }).filter(Boolean)
    var idx = -1, npa = '', loc = ''
    for (var i = righe.length - 1; i >= 0; i--) {
      var m = /^(?:(?:CH|FL|LI|[A-Z]{1,2})-)?(\d{3,6})\s+(.+)$/.exec(righe[i])
      if (m) { idx = i; npa = m[1]; loc = m[2]; break }
    }
    if (idx < 0) return null
    var via = righe.slice(0, idx).join(' '), civico = ''
    var mc = /^(.*\D)\s+(\d+\s?[a-zA-Z]?(?:[\/-]\d+[a-zA-Z]?)?)$/.exec(via)
    if (mc) { via = mc[1].trim(); civico = mc[2].replace(/\s+/g, '') }
    return { nome: String(nome || '').replace(/\s+/g, ' ').trim(), via: via, civico: civico, npa: npa, localita: loc,
      paese: (String(paese || '').trim().toUpperCase() === 'FL' ? 'LI' : String(paese || '').trim().toUpperCase()) || 'CH' }
  }
  function importoQr(x) {
    var n = Math.round(Number(x) * 100)
    if (!isFinite(n)) return null
    return (n / 100).toFixed(2)
  }
  // dati: { iban, creditore{nome,via,civico,npa,localita,paese}, importo, valuta, debitore|null, riferimento, messaggio }
  function payloadQr(d) {
    function ind(a) {
      return a ? ['S', a.nome || '', a.via || '', a.civico || '', a.npa || '', a.localita || '', a.paese || ''] : ['', '', '', '', '', '', '']
    }
    var campi = ['SPC', '0200', '1', ibanNudoQ(d.iban)]
      .concat(ind(d.creditore))
      .concat(['', '', '', '', '', '', ''])            // creditore finale: riservato, vuoto
      .concat([d.importo == null ? '' : importoQr(d.importo), d.valuta])
      .concat(ind(d.debitore))
      .concat([d.riferimento ? 'SCOR' : 'NON', d.riferimento || '', d.messaggio || '', 'EPD'])
    return campi.join('\r\n')
  }
  var NOMI_CAMPI = ['QRType', 'Version', 'Coding', 'IBAN',
    'Cdtr.AdrTp', 'Cdtr.Name', 'Cdtr.StrtNmOrAdrLine1', 'Cdtr.BldgNbOrAdrLine2', 'Cdtr.PstCd', 'Cdtr.TwnNm', 'Cdtr.Ctry',
    'UltmtCdtr.AdrTp', 'UltmtCdtr.Name', 'UltmtCdtr.StrtNm', 'UltmtCdtr.BldgNb', 'UltmtCdtr.PstCd', 'UltmtCdtr.TwnNm', 'UltmtCdtr.Ctry',
    'Amt', 'Ccy',
    'UltmtDbtr.AdrTp', 'UltmtDbtr.Name', 'UltmtDbtr.StrtNmOrAdrLine1', 'UltmtDbtr.BldgNbOrAdrLine2', 'UltmtDbtr.PstCd', 'UltmtDbtr.TwnNm', 'UltmtDbtr.Ctry',
    'RmtInf.Tp', 'RmtInf.Ref', 'RmtInf.Ustrd', 'RmtInf.Trailer']
  function leggiPayload(s) {
    var campi = String(s).split(/\r\n|\n/)
    var o = { _campi: campi }
    NOMI_CAMPI.forEach(function (n, i) { o[n] = campi[i] })
    if (campi.length > NOMI_CAMPI.length) o.StrdBkgInf = campi[NOMI_CAMPI.length]
    return o
  }
  // Lettere ammesse (SIX v2.x: Latin di base + Latin-1 + Latin esteso A + poche altre).
  function carattereAmmesso(c) {
    var n = c.codePointAt(0)
    return (n >= 0x20 && n <= 0x7E) || (n >= 0xA0 && n <= 0x17F) || n === 0x218 || n === 0x219 || n === 0x21A || n === 0x21B || n === 0x20AC
  }
  // Il controllo campo per campo contro le regole SIX. Torna l'elenco degli errori (vuoto = a posto).
  function controllaPayloadSix(s) {
    var err = []
    if (/\r\n$|\n$/.test(s)) err.push('il testo finisce con un a capo (vietato dopo l’ultimo campo)')
    var c = String(s).split(/\r\n|\n/)
    if (c.length < 31) { err.push('campi: ' + c.length + ' invece di almeno 31'); return err }
    if (c.length > 34) err.push('troppi campi: ' + c.length)
    if (c[0] !== 'SPC') err.push('QRType deve essere «SPC»')
    if (c[1] !== '0200') err.push('Version deve essere «0200»')
    if (c[2] !== '1') err.push('Coding deve essere «1» (UTF-8)')
    var ib = controllaIbanQr(c[3]); if (!ib.ok) err.push('IBAN: ' + ib.motivo)
    if (c[3] !== ibanNudoQ(c[3])) err.push('IBAN con spazi o minuscole')
    function indirizzo(da, nome, obbligatorio) {
      var tp = c[da]
      var vuoto = c.slice(da, da + 7).every(function (x) { return x === '' })
      if (vuoto) { if (obbligatorio) err.push(nome + ': manca'); return }
      if (tp !== 'S') err.push(nome + ': tipo d’indirizzo «' + tp + '» (va «S», strutturato)')
      if (!c[da + 1] || c[da + 1].length > 70) err.push(nome + ': nome vuoto o più lungo di 70')
      if (c[da + 2].length > 70) err.push(nome + ': via più lunga di 70')
      if (c[da + 3].length > 16) err.push(nome + ': numero civico più lungo di 16')
      if (!c[da + 4] || c[da + 4].length > 16) err.push(nome + ': NPA vuoto o più lungo di 16')
      if (!c[da + 5] || c[da + 5].length > 35) err.push(nome + ': località vuota o più lunga di 35')
      if (!/^[A-Z]{2}$/.test(c[da + 6])) err.push(nome + ': paese non di 2 lettere')
    }
    indirizzo(4, 'Creditore', true)
    if (c.slice(11, 18).some(function (x) { return x !== '' })) err.push('Creditore finale: deve restare vuoto')
    if (c[18] !== '') {
      // 104.8 (controllo separato R5) — un importo troppo grande lo dice, invece di «non è nel formato».
      if (/^\d{10,}\.\d{2}$/.test(c[18])) err.push('Importo ' + c[18] + ' troppo grande: il QR svizzero arriva al massimo a 999999999.99')
      else if (!/^\d{1,9}\.\d{2}$/.test(c[18])) err.push('Importo: «' + c[18] + '» non è nel formato 1234.50')
      else if (Number(c[18]) < 0.01 || Number(c[18]) > 999999999.99) err.push('Importo fuori da 0.01–999999999.99')
    }
    if (c[19] !== 'CHF' && c[19] !== 'EUR') err.push('Valuta: «' + c[19] + '» (solo CHF o EUR)')
    indirizzo(20, 'Debitore', false)
    var tp = c[27], ref = c[28]
    if (tp === 'SCOR') { if (!rfValido(ref)) err.push('Riferimento RF non valido: ' + ref) } else if (tp === 'QRR') { err.push('Riferimento QRR non previsto (serve il QR-IBAN)') } else if (tp === 'NON') { if (ref !== '') err.push('Con «NON» il riferimento deve restare vuoto') } else err.push('Tipo di riferimento sconosciuto: ' + tp)
    if (c[29].length > 140) err.push('Informazioni supplementari più lunghe di 140')
    if (c[30] !== 'EPD') err.push('Trailer deve essere «EPD»')
    if (c[31] != null && c[31].length > 140) err.push('Informazioni di fatturazione più lunghe di 140')
    if ((c[29] || '').length + (c[31] || '').length > 140) err.push('Informazioni supplementari + di fatturazione più lunghe di 140 insieme')
    for (var i = 0; i < s.length; i++) { var ch = s.charAt(i); if (ch !== '\r' && ch !== '\n' && !carattereAmmesso(ch)) { err.push('carattere non ammesso: «' + ch + '»'); break } }
    if (s.length > CARATTERI_MAX_SIX) err.push('testo più lungo di ' + CARATTERI_MAX_SIX + ' caratteri')
    return err
  }
  // Sostituisce i caratteri non ammessi (es. «’» → «'») invece di lasciarli: il QR resta valido.
  function pulisciTesto(s) {
    return String(s == null ? '' : s).replace(/[‘’‚′]/g, "'").replace(/[“”„«»]/g, '"')
      .replace(/[–—]/g, '-').replace(/…/g, '...').replace(/\s+/g, ' ').trim()
      .split('').map(function (c) { return carattereAmmesso(c) ? c : '.' }).join('')
  }

  // ══ DISEGNO (SVG, misure in millimetri) ═══════════════════════════════════
  var QR_MM = 46, CROCE_MM = 7
  // Il QR da solo, con il bordo bianco di 5 mm (per la rilettura e per la stampa).
  function svgQrSolo(q, conBordo) {
    var bordo = conBordo ? 5 : 0, tot = QR_MM + 2 * bordo, m = QR_MM / q.lato
    var path = ''
    for (var y = 0; y < q.lato; y++) {
      var x = 0
      while (x < q.lato) {
        if (!q.moduli[y][x]) { x++; continue }
        var x2 = x
        while (x2 < q.lato && q.moduli[y][x2]) x2++
        path += 'M' + r4(bordo + x * m) + ' ' + r4(bordo + y * m) + 'h' + r4((x2 - x) * m) + 'v' + r4(m) + 'h' + r4(-(x2 - x) * m) + 'z'
        x = x2
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + tot + 'mm" height="' + tot + 'mm" viewBox="0 0 ' + tot + ' ' + tot + '" shape-rendering="crispEdges">' +
      '<rect x="0" y="0" width="' + tot + '" height="' + tot + '" fill="#fff"/>' +
      '<path d="' + path + '" fill="#000"/>' + croceSvg(bordo + QR_MM / 2, bordo + QR_MM / 2) + '</svg>'
  }
  // La croce svizzera: quadrato bianco 7 mm, quadrato nero, croce bianca (proporzioni della bandiera).
  function croceSvg(cx, cy) {
    var b = CROCE_MM, n = 6.0, lw = n * 6 / 32 * 1.17, ll = n * 20 / 32 * 1.02
    return '<rect x="' + r4(cx - b / 2) + '" y="' + r4(cy - b / 2) + '" width="' + b + '" height="' + b + '" fill="#fff"/>' +
      '<rect x="' + r4(cx - n / 2) + '" y="' + r4(cy - n / 2) + '" width="' + n + '" height="' + n + '" fill="#000"/>' +
      '<rect x="' + r4(cx - lw / 2) + '" y="' + r4(cy - ll / 2) + '" width="' + r4(lw) + '" height="' + r4(ll) + '" fill="#fff"/>' +
      '<rect x="' + r4(cx - ll / 2) + '" y="' + r4(cy - lw / 2) + '" width="' + r4(ll) + '" height="' + r4(lw) + '" fill="#fff"/>'
  }
  function r4(x) { return Math.round(x * 10000) / 10000 }
  function escX(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }
  // A capo a fine parola, al massimo `max` caratteri per riga.
  function aCapo(testo, max) {
    var parole = String(testo || '').split(' '), righe = [], cur = ''
    parole.forEach(function (p) {
      while (p.length > max) { if (cur) { righe.push(cur); cur = '' } righe.push(p.slice(0, max)); p = p.slice(max) }
      if (!cur) cur = p
      else if ((cur + ' ' + p).length <= max) cur += ' ' + p
      else { righe.push(cur); cur = p }
    })
    if (cur) righe.push(cur)
    return righe
  }
  function importoStampa(x) {   // «2 129.00»: spazio come separatore delle migliaia (regola SIX)
    var s = importoQr(x)
    if (s == null) return ''
    var p = s.split('.')
    return p[0].replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + '.' + p[1]
  }
  function righeIndirizzo(a) {
    if (!a) return []
    var r = [a.nome]
    var via = [a.via, a.civico].filter(Boolean).join(' ')
    if (via) r.push(via)
    r.push((a.paese && a.paese !== 'CH' ? a.paese + '-' : '') + a.npa + ' ' + a.localita)
    return r
  }
  var PT = 0.3528   // 1 punto tipografico in mm
  // La sezione intera: ricevuta (62 mm) + sezione pagamento (148 mm), 210 × 105 mm.
  // d come payloadQr + { qrSvgInterno } ; testi in italiano (etichette ufficiali SIX).
  function svgSezione(d, q) {
    var o = []
    var font = 'font-family="Arial, Helvetica, \'Liberation Sans\', sans-serif"'
    function testo(x, y, s, pt, grassetto, ancora) {
      o.push('<text x="' + r4(x) + '" y="' + r4(y) + '" font-size="' + r4(pt * PT) + '"' + (grassetto ? ' font-weight="bold"' : '') +
        (ancora ? ' text-anchor="' + ancora + '"' : '') + '>' + escX(s) + '</text>')
    }
    // Un blocco «titolo + righe»: torna la y dopo il blocco.
    function blocco(x, y, titolo, righe, ptT, ptV, inter, max) {
      testo(x, y + ptT * PT, titolo, ptT, true)
      y += ptT * PT + 0.8
      righe.forEach(function (r) { aCapo(r, max).forEach(function (rr) { y += inter; testo(x, y, rr, ptV) }) })
      return y + inter * 0.9
    }
    function angoli(x, y, w, h) {   // il riquadro vuoto da riempire a mano: solo gli angoli
      var l = 3, s = ' stroke="#000" stroke-width="0.25" fill="none"'
      o.push('<path d="M' + x + ' ' + (y + l) + 'V' + y + 'H' + (x + l) + 'M' + (x + w - l) + ' ' + y + 'H' + (x + w) + 'V' + (y + l) +
        'M' + (x + w) + ' ' + (y + h - l) + 'V' + (y + h) + 'H' + (x + w - l) + 'M' + (x + l) + ' ' + (y + h) + 'H' + x + 'V' + (y + h - l) + '"' + s + '/>')
    }
    o.push('<rect x="0" y="0" width="210" height="105" fill="#fff"/>')
    // Linee di taglio (foglio senza perforazione) e forbici.
    o.push('<line x1="0" y1="0.2" x2="210" y2="0.2" stroke="#000" stroke-width="0.2" stroke-dasharray="1.2 0.8"/>')
    o.push('<line x1="62" y1="0" x2="62" y2="105" stroke="#000" stroke-width="0.2" stroke-dasharray="1.2 0.8"/>')
    o.push('<text x="5" y="1.6" font-size="3.4" ' + font + '>✂</text>')
    o.push('<text x="62.6" y="10" font-size="3.4" ' + font + ' transform="rotate(90 62.6 10)">✂</text>')

    var cr = righeIndirizzo(d.creditore), db = righeIndirizzo(d.debitore)
    var conto = [aGruppi(d.iban)].concat(cr)
    var rif = d.riferimento ? aGruppi(d.riferimento) : ''
    // ── Ricevuta ──
    testo(5, 5 + 11 * PT, 'Ricevuta', 11, true)
    var y = 5 + 7 + 2
    y = blocco(5, y, 'Conto / Pagabile a', conto, 6, 8, 9 * PT, 34)
    if (rif) y = blocco(5, y, 'Riferimento', [rif], 6, 8, 9 * PT, 34)
    if (db.length) y = blocco(5, y, 'Pagabile da', db, 6, 8, 9 * PT, 34)
    else { testo(5, y + 6 * PT, 'Pagabile da (nome/indirizzo)', 6, true); angoli(5, y + 6 * PT + 1, 52, 20) }
    testo(5, 68 + 6 * PT, 'Valuta', 6, true); testo(22, 68 + 6 * PT, 'Importo', 6, true)
    testo(5, 68 + 6 * PT + 9 * PT + 0.8, d.valuta, 8); testo(22, 68 + 6 * PT + 9 * PT + 0.8, importoStampa(d.importo), 8)
    testo(57, 82 + 6 * PT, 'Punto di accettazione', 6, true, 'end')
    // ── Sezione pagamento ──
    testo(67, 5 + 11 * PT, 'Sezione pagamento', 11, true)
    o.push('<g transform="translate(67 17)">' + q + '</g>')
    testo(67, 68 + 8 * PT, 'Valuta', 8, true); testo(84, 68 + 8 * PT, 'Importo', 8, true)
    testo(67, 68 + 8 * PT + 11 * PT + 0.8, d.valuta, 10); testo(84, 68 + 8 * PT + 11 * PT + 0.8, importoStampa(d.importo), 10)
    var y2 = 5
    y2 = blocco(118, y2, 'Conto / Pagabile a', conto, 8, 10, 11 * PT, 46)
    if (rif) y2 = blocco(118, y2, 'Riferimento', [rif], 8, 10, 11 * PT, 46)
    if (d.messaggio) y2 = blocco(118, y2, 'Informazioni supplementari', [d.messaggio], 8, 10, 11 * PT, 46)
    if (db.length) y2 = blocco(118, y2, 'Pagabile da', db, 8, 10, 11 * PT, 46)
    else { testo(118, y2 + 8 * PT, 'Pagabile da (nome/indirizzo)', 8, true); angoli(118, y2 + 8 * PT + 1, 65, 25) }
    return '<svg xmlns="http://www.w3.org/2000/svg" class="inv-qrsvg" width="210mm" height="105mm" viewBox="0 0 210 105" ' + font + '>' +
      o.join('') + '</svg>'
  }
  // Il QR (senza bordo) come gruppo da mettere dentro la sezione.
  function gruppoQr(q) {
    return svgQrSolo(q, false).replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '')
  }

  // ── Disegno del QR in pixel (per la rilettura in node e come riserva) ─────
  // Stessa geometria dell'SVG: bordo 5 mm, QR 46 mm, croce 7 mm. `pxMm` = pixel per mm.
  function rasterizzaQr(q, pxMm) {
    var tot = QR_MM + 10, W = Math.round(tot * pxMm), data = new Uint8ClampedArray(W * W * 4).fill(255)
    function rett(x, y, w, h, nero) {
      var X0 = Math.round(x * pxMm), Y0 = Math.round(y * pxMm), X1 = Math.round((x + w) * pxMm), Y1 = Math.round((y + h) * pxMm)
      for (var yy = Y0; yy < Y1; yy++) for (var xx = X0; xx < X1; xx++) { var o = (yy * W + xx) * 4, v = nero ? 0 : 255; data[o] = data[o + 1] = data[o + 2] = v }
    }
    var m = QR_MM / q.lato
    for (var y = 0; y < q.lato; y++) for (var x = 0; x < q.lato; x++) if (q.moduli[y][x]) rett(5 + x * m, 5 + y * m, m, m, true)
    var c = 5 + QR_MM / 2, b = CROCE_MM, n = 6.0, lw = n * 6 / 32 * 1.17, ll = n * 20 / 32 * 1.02
    rett(c - b / 2, c - b / 2, b, b, false); rett(c - n / 2, c - n / 2, n, n, true)
    rett(c - lw / 2, c - ll / 2, lw, ll, false); rett(c - ll / 2, c - lw / 2, ll, lw, false)
    return { width: W, height: W, data: data }
  }

  var QRF = {
    _rsEcc: function (dati, n) { return rsResto(dati, rsDivisore(n)) },
    codifica: codifica, utf8: utf8, daUtf8: daUtf8, leggiImmagine: leggiImmagine, rsCorreggi: rsCorreggi,
    bitsFormato: bitsFormato, bitsVersione: bitsVersione, codewordsDati: codewordsDati, posizioniAllineamento: posizioniAllineamento,
    rfDaNumero: rfDaNumero, rfValido: rfValido, aGruppi: aGruppi, controllaIbanQr: controllaIbanQr, eQrIban: eQrIbanQ,
    indirizzoStrutturato: indirizzoStrutturato, importoQr: importoQr, importoStampa: importoStampa,
    payloadQr: payloadQr, leggiPayload: leggiPayload, controllaPayloadSix: controllaPayloadSix, pulisciTesto: pulisciTesto,
    svgQrSolo: svgQrSolo, svgSezione: svgSezione, gruppoQr: gruppoQr, rasterizzaQr: rasterizzaQr,
    VERSIONE_MAX_SIX: VERSIONE_MAX_SIX, CARATTERI_MAX_SIX: CARATTERI_MAX_SIX, QR_MM: QR_MM, CROCE_MM: CROCE_MM
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = QRF
  else radice.QRF = QRF
})(typeof window !== 'undefined' ? window : this)
