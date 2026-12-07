'use strict';

/* ---------- Konfiguration ---------- */
const API_FORECAST = 'https://api.open-meteo.com/v1/forecast';
const API_GEO = 'https://geocoding-api.open-meteo.com/v1/search';
// Pollen und Luftqualität (CAMS-Modelle über Open-Meteo; Pollen nur Europa, 4 Tage)
const API_AIR = 'https://air-quality-api.open-meteo.com/v1/air-quality';
// Amtliche DWD-Warnungen je Gemeinde (WFS des DWD-GeoServers, JSON, CORS erlaubt)
const API_WARN = 'https://maps.dwd.de/geoserver/dwd/ows';
const STALE_MS = 10 * 60 * 1000;   // ab diesem Alter wird neu geladen
const TIMEOUT_MS = 10000;
const WARN_TIMEOUT_MS = 25000;
const AIR_MAX_AGE_MS = 6 * 60 * 60 * 1000; // ältere gespeicherte Pollen-/Luftdaten werden verworfen
const RESUME_TODAY_MS = 60 * 1000; // so lange im Hintergrund → beim Zurückkehren wieder Tab „Heute“
const K = { loc: 'wx.loc', data: 'wx.data', recent: 'wx.recent', feel: 'wx.feel' };
// Erhöhen, wenn sich Abruf oder Modellwahl ändert: alte gespeicherte Wetterdaten werden dann verworfen.
const DATA_V = 5;
// Gestern mitladen (Vergleich „wärmer/kälter als gestern“). Achtung: daily/hourly beginnen dadurch einen Tag früher.
const PAST_DAYS = 1;

const $ = (s) => document.querySelector(s);
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* Speicher voll/gesperrt */ } },
};

const state = {
  loc: store.get(K.loc),          // {name, sub, lat, lon, gps}
  data: null,                     // Open-Meteo-Antwort
  fetchedAt: 0,
  offline: false,
  view: 'today',                  // Start immer im Tab „Heute“; sonst 'd7' oder 'd15'
  day: null,                      // 'YYYY-MM-DD' des aufgeklappten Tages in der Tagesliste
  loading: false,
  warnings: [],                   // amtliche DWD-Warnungen für den Ort
  warnFailed: false,              // letzter Warnungsabruf fehlgeschlagen
  warnAt: 0,                      // Zeitpunkt des letzten erfolgreichen Warnungsabrufs
  air: null,                      // Pollen und Luftqualität (Open-Meteo Air Quality)
  airFailed: false,
  airAt: 0,
};

/* ---------- WMO-Wettercodes ---------- */
const WMO = {
  0: 'Klar', 1: 'Überwiegend klar', 2: 'Teilweise bewölkt', 3: 'Bedeckt',
  45: 'Nebel', 48: 'Reifnebel',
  51: 'Leichter Nieselregen', 53: 'Nieselregen', 55: 'Starker Nieselregen',
  56: 'Gefrierender Nieselregen', 57: 'Starker gefrierender Nieselregen',
  61: 'Leichter Regen', 63: 'Regen', 65: 'Starker Regen',
  66: 'Gefrierender Regen', 67: 'Starker gefrierender Regen',
  71: 'Leichter Schneefall', 73: 'Schneefall', 75: 'Starker Schneefall', 77: 'Schneegriesel',
  80: 'Leichte Regenschauer', 81: 'Regenschauer', 82: 'Heftige Regenschauer',
  85: 'Schneeschauer', 86: 'Starke Schneeschauer',
  95: 'Gewitter', 96: 'Gewitter mit Hagel', 99: 'Schweres Gewitter mit Hagel',
};
const SNOW = new Set([71, 73, 75, 77, 85, 86]);
const THUNDER = new Set([95, 96, 99]);
const wxText = (code) => WMO[code] || '–';

/* ---------- SVG-Wettericons ---------- */
const SVGNS = 'http://www.w3.org/2000/svg';
function sv(tag, attrs = {}, cls) {
  const e = document.createElementNS(SVGNS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (cls) e.setAttribute('class', cls);
  return e;
}
const CLOUD = 'M10 25h13a5 5 0 0 0 1-9.9 7 7 0 0 0-13.4 1.6A4.2 4.2 0 0 0 10 25z';
const MOON = 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z';

function gSun(cx, cy, r) {
  const g = sv('g');
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 4, c = Math.cos(a), s = Math.sin(a);
    g.append(sv('line', { x1: cx + (r + 2) * c, y1: cy + (r + 2) * s, x2: cx + (r + 4.2) * c, y2: cy + (r + 4.2) * s }, 'ic-ray'));
  }
  g.append(sv('circle', { cx, cy, r }, 'ic-sun'));
  return g;
}
const gMoon = (tx, ty, k) => sv('path', { d: MOON, transform: `translate(${tx} ${ty}) scale(${k})` }, 'ic-moon');
const gCloud = (tx, ty, k = 1, cls = 'ic-cloud') => sv('path', { d: CLOUD, transform: `translate(${tx} ${ty}) scale(${k})` }, cls);
function gDrops(xs, y, len = 4) {
  const g = sv('g');
  xs.forEach((x, n) => {
    const yy = y + (n % 2) * 2.5;
    g.append(sv('line', { x1: x, y1: yy, x2: x - 1.4, y2: yy + len }, 'ic-drop'));
  });
  return g;
}
function gFlakes(xs, y) {
  const g = sv('g');
  xs.forEach((x, n) => g.append(sv('circle', { cx: x, cy: y + (n % 2) * 3, r: 1.6 }, 'ic-flake')));
  return g;
}

/** Erzeugt ein Wettericon als Inline-SVG (32er-Raster). */
function icon(code, isDay = 1, big = false) {
  const svg = sv('svg', { viewBox: '0 0 32 32', 'aria-hidden': 'true' }, big ? 'wi big' : 'wi');
  const night = !isDay;
  const up = (cls) => gCloud(0, -6, 1, cls);
  switch (true) {
    case code === 0:
      svg.append(night ? gMoon(4, 4, 1.05) : gSun(16, 16, 6.5));
      break;
    case code === 1:
      svg.append(night ? gMoon(2, 2, 0.95) : gSun(13, 13, 6), gCloud(9, 9, 0.68));
      break;
    case code === 2:
      svg.append(night ? gMoon(1, 0, 0.8) : gSun(11, 10, 5), gCloud(1, 1));
      break;
    case code === 3:
      svg.append(gCloud(-4, -5, 0.9, 'ic-cloud2'), gCloud(1, 1));
      break;
    case code === 45 || code === 48: {
      const g = sv('g');
      [23, 27].forEach((y, n) => g.append(sv('line', { x1: 7 + n * 3, y1: y, x2: 27 - n * 2, y2: y }, 'ic-fog')));
      svg.append(gCloud(0, -6), g);
      break;
    }
    case code === 51 || code === 53:
      svg.append(up(), gDrops([13, 20], 22, 3));
      break;
    case code === 56 || code === 57 || code === 66 || code === 67:
      svg.append(up(), gDrops([12, 22], 22), gFlakes([17], 24));
      break;
    case code === 80 || code === 81:
      if (!night) svg.append(gSun(10, 8, 4));
      svg.append(up(), gDrops([12, 17, 22], 22));
      break;
    case code === 55 || code === 61 || code === 63:
      svg.append(up(), gDrops([12, 17, 22], 22));
      break;
    case code === 65 || code === 82:
      svg.append(up('ic-cloud2'), gDrops([10, 15, 20, 25], 22, 5));
      break;
    case SNOW.has(code):
      svg.append(up(), gFlakes([11, 17, 23], 23));
      break;
    case THUNDER.has(code):
      svg.append(up('ic-cloud2'), sv('path', { d: 'M17 17l-4 7h4l-2 6 6-8h-4l2-5z' }, 'ic-bolt'));
      break;
    default:
      svg.append(gCloud(1, 1));
  }
  return svg;
}

/* ---------- Hilfsfunktionen ---------- */
const r0 = (v) => (v == null || Number.isNaN(v) ? '–' : String(Math.round(v)));
const deg = (v) => `${r0(v)}°`;
const mm1 = (v) => (v < 10 ? v.toFixed(1).replace('.', ',') : String(Math.round(v)));
const mmTot = (v) => (v < 1 ? v.toFixed(1).replace('.', ',') : String(Math.round(v)));
const fmtTime = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });
const fmtStamp = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const fmtWd = new Intl.DateTimeFormat('de-DE', { weekday: 'short' });
const fmtDm = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit' });
const fmtLong = new Intl.DateTimeFormat('de-DE', { weekday: 'long', day: 'numeric', month: 'long' });
const parseDay = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const hhmm = (iso) => (iso ? iso.slice(11, 16) : '–');
/** Stunde aus ISO-Zeit; back=1 liefert den Beginn des vorangehenden Stundenintervalls. */
const hourOf = (iso, back = 0) => (Number(iso.slice(11, 13)) - back + 24) % 24;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

/** Aktuelle Ortszeit des Standorts als 'YYYY-MM-DDTHH' (Open-Meteo liefert Ortszeit ohne Offset). */
function locNowKey(d) {
  return new Date(Date.now() + (d.utc_offset_seconds || 0) * 1000).toISOString().slice(0, 13);
}
function nowHourIndex(d) {
  const key = locNowKey(d);
  const t = d.hourly.time;
  const i = t.findIndex((x) => x.slice(0, 13) >= key);
  return i < 0 ? t.length - 1 : i;
}
function todayIndex(d) {
  const i = d.daily.time.indexOf(locNowKey(d).slice(0, 10));
  return i < 0 ? 0 : i;
}
function dayLabel(d, iso) {
  const today = locNowKey(d).slice(0, 10);
  const tomorrow = new Date(parseDay(today).getTime() + 86400000);
  if (iso === today) return 'Heute';
  if (parseDay(iso).getTime() === tomorrow.getTime()) return 'Morgen';
  return fmtWd.format(parseDay(iso)).replace('.', '');
}

/* ---------- Netzwerk ---------- */
async function getJSON(url, timeout = TIMEOUT_MS) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

/*
 * Modellwahl: „best_match“ nutzt in Deutschland bis ca. Tag 7 die DWD-ICON-Modelle und wechselt dann
 * das Modell. Das erzeugte Ausreißer (ICON allein deutlich kälter als ECMWF/GFS) und Mischtage am
 * Modellwechsel. Deshalb: heute + morgen hochaufgelöst (best_match, z. B. ICON-D2 2 km),
 * ab übermorgen durchgehend ECMWF IFS (9 km, 15 Tage). Gewechselt wird nur um Mitternacht.
 */
const MODEL_SHORT = 'best_match';
const MODEL_LONG = 'ecmwf_ifs';
const SHORT_DAYS = 2;
const VARS = {
  hourly: 'temperature_2m,apparent_temperature,precipitation_probability,precipitation,weather_code,wind_speed_10m,wind_gusts_10m,is_day,soil_temperature_0cm,uv_index',
  daily: 'weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,apparent_temperature_min,precipitation_sum,precipitation_probability_max,sunrise,sunset',
  // 15-Minuten-Werte (Summe der VORANGEHENDEN 15 min); in Mitteleuropa echt aus ICON-D2, sonst interpoliert
  minutely_15: 'precipitation,rain,snowfall',
};

/** Fügt die Modellreihen (…_best_match / …_ecmwf_ifs) zu einer Reihe zusammen; fehlt ein Wert, springt das andere Modell ein. */
function mergeModels(raw) {
  // Wechsel ab übermorgen; „heute“ aus current.time, da past_days die Reihen nach vorn verlängert
  const ti = raw.daily.time.indexOf(str(raw.current?.time).slice(0, 10));
  const split = raw.daily.time[(ti < 0 ? PAST_DAYS : ti) + SHORT_DAYS] || '9999';
  const out = { ...raw };
  for (const sec of ['hourly', 'daily', 'minutely_15']) {
    const src = raw[sec];
    if (!Array.isArray(src?.time)) { delete out[sec]; continue; }
    const time = src.time;
    const merged = { time };
    for (const v of VARS[sec].split(',')) {
      const a = src[`${v}_${MODEL_SHORT}`] || src[v];
      const b = src[`${v}_${MODEL_LONG}`];
      merged[v] = time.map((t, i) => {
        const first = t < split ? a : b, second = t < split ? b : a;
        return first?.[i] ?? second?.[i] ?? null;
      });
    }
    out[sec] = merged;
  }
  return out;
}

async function fetchForecast(loc) {
  const p = new URLSearchParams({
    latitude: loc.lat, longitude: loc.lon, timezone: 'auto', forecast_days: '16', past_days: String(PAST_DAYS),
    models: `${MODEL_SHORT},${MODEL_LONG}`,
    current: 'temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,wind_gusts_10m,is_day',
    hourly: VARS.hourly,
    daily: VARS.daily,
    minutely_15: VARS.minutely_15,
    forecast_minutely_15: '12', // 3 h: laufende Viertelstunde + 2 h Ausblick
  });
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = await getJSON(`${API_FORECAST}?${p}`);
      if (!Array.isArray(raw?.hourly?.time) || !Array.isArray(raw?.daily?.time) || !raw.current) throw new Error('Ungültige Antwort');
      return mergeModels(raw);
    } catch (e) {
      lastErr = e;
      if (attempt === 0) await new Promise((res) => setTimeout(res, 800));
    }
  }
  throw lastErr;
}

const sameLoc = (a, b) => a && b && a.lat === b.lat && a.lon === b.lon;

/* DWD-Warnungen: nur für Orte in Deutschland (grobe Begrenzung, außerhalb liefert der DWD nichts). */
const inGermany = (loc) => loc && loc.lat >= 47.2 && loc.lat <= 55.1 && loc.lon >= 5.8 && loc.lon <= 15.1;
const WARN_LEVEL = { Minor: 1, Moderate: 2, Severe: 3, Extreme: 4 }; // gelb, orange, rot, violett
const str = (v) => (typeof v === 'string' ? v : '');

async function fetchWarnings(loc) {
  if (!inGermany(loc)) return [];
  const lat = Number(loc.lat), lon = Number(loc.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return [];
  const p = new URLSearchParams({
    service: 'WFS', version: '2.0.0', request: 'GetFeature', typeName: 'dwd:Warnungen_Gemeinden',
    outputFormat: 'application/json',
    propertyName: 'IDENTIFIER,STATUS,MSGTYPE,EVENT,HEADLINE,DESCRIPTION,INSTRUCTION,SEVERITY,ONSET,EXPIRES',
    CQL_FILTER: `INTERSECTS(THE_GEOM,POINT(${lat} ${lon}))`, // Achsenfolge lat lon (EPSG:4326)
  });
  // Der DWD-Server braucht mal 1 s, mal über 10 s; Warnungen werden nachgereicht, daher großzügig warten
  const raw = await getJSON(`${API_WARN}?${p}`, WARN_TIMEOUT_MS);
  if (!Array.isArray(raw?.features)) throw new Error('Ungültige Warnungen');
  const seen = new Set();
  return raw.features
    .map((f) => f?.properties || {})
    .filter((w) => w.STATUS === 'Actual' && w.MSGTYPE !== 'Cancel' && str(w.HEADLINE))
    .map((w) => ({
      id: str(w.IDENTIFIER), event: str(w.EVENT), headline: str(w.HEADLINE),
      desc: str(w.DESCRIPTION), instr: str(w.INSTRUCTION),
      level: WARN_LEVEL[w.SEVERITY] || 1, onset: str(w.ONSET), expires: str(w.EXPIRES),
    }))
    .filter((w) => { const key = w.id || `${w.headline}|${w.onset}`; return !seen.has(key) && seen.add(key); })
    .sort((a, b) => b.level - a.level || a.onset.localeCompare(b.onset));
}

/* Pollen und Luftqualität: stündliche Modellwerte für heute und 3 weitere Tage. */
const POLLEN = ['alder_pollen', 'birch_pollen', 'grass_pollen', 'mugwort_pollen', 'ragweed_pollen', 'olive_pollen'];
const AIR_VARS = [...POLLEN, 'european_aqi', 'pm2_5', 'pm10', 'nitrogen_dioxide', 'ozone'];

async function fetchAir(loc) {
  const p = new URLSearchParams({
    latitude: loc.lat, longitude: loc.lon, timezone: 'auto', forecast_days: '4',
    current: 'european_aqi,pm2_5,pm10,nitrogen_dioxide,ozone',
    hourly: AIR_VARS.join(','),
  });
  const raw = await getJSON(`${API_AIR}?${p}`);
  if (!Array.isArray(raw?.hourly?.time)) throw new Error('Ungültige Luftdaten');
  // Nur benötigte Felder behalten (localStorage)
  const hourly = { time: raw.hourly.time };
  for (const v of AIR_VARS) hourly[v] = Array.isArray(raw.hourly[v]) ? raw.hourly[v] : [];
  return { current: raw.current || null, hourly, utc_offset_seconds: raw.utc_offset_seconds || 0 };
}

async function refresh(force = false) {
  if (!state.loc || state.loading) return;
  if (!force && state.data && Date.now() - state.fetchedAt < STALE_MS) return;
  state.loading = true;
  setBusy(true);
  if (!state.data) setStatus('Lade Wetterdaten …');
  const loc = state.loc;
  // Warnungen laufen parallel und werden nachgereicht: Der DWD-Server antwortet teils erst nach Sekunden,
  // die Vorhersage soll darauf nicht warten, und sein Ausfall darf sie nicht verhindern.
  const seq = ++warnSeq; // nur das Ergebnis des jüngsten Abrufs übernehmen
  const warnP = fetchWarnings(loc).then((v) => ({ ok: true, v }), () => ({ ok: false }));
  const airP = fetchAir(loc).then((v) => ({ ok: true, v }), () => ({ ok: false }));
  try {
    const d = await fetchForecast(loc);
    if (!sameLoc(loc, state.loc)) return; // Ort wurde inzwischen gewechselt
    state.data = d;
    state.fetchedAt = Date.now();
    state.offline = false;
    saveData();
    render();
  } catch {
    if (!sameLoc(loc, state.loc)) return;
    state.offline = true;
    if (state.data) render();
    else setStatus('Wetterdaten nicht erreichbar. Bitte Verbindung prüfen und erneut versuchen.', true);
  } finally {
    state.loading = false;
    setBusy(false);
    // Ort während des Abrufs gewechselt: Der Abruf für den neuen Ort wurde wegen „loading“ abgewiesen → jetzt nachholen
    if (!sameLoc(loc, state.loc)) setTimeout(() => refresh(true), 0);
  }
  // Warnungen und Luftdaten einzeln nachreichen, sobald sie da sind
  const late = (p, apply) => p.then((r) => {
    if (seq !== warnSeq || !sameLoc(loc, state.loc) || !state.data) return;
    apply(r);
    saveData();
    render();
  });
  await Promise.all([
    late(warnP, (w) => {
      if (w.ok) { state.warnings = w.v; state.warnAt = Date.now(); state.warnFailed = false; } else state.warnFailed = true;
    }),
    late(airP, (a) => {
      if (a.ok) { state.air = a.v; state.airAt = Date.now(); state.airFailed = false; } else state.airFailed = true;
    }),
  ]);
}
let warnSeq = 0;

function saveData() {
  store.set(K.data, {
    v: DATA_V, loc: state.loc, fetchedAt: state.fetchedAt, data: state.data,
    warnings: state.warnings, warnAt: state.warnAt, air: state.air, airAt: state.airAt,
  });
}

/** Lade-Anzeige: Knopf oben dreht sich; ein ausgelöstes Pull-Symbol verschwindet am Ende (laufendes Ziehen bleibt). */
function setBusy(on) {
  $('#btn-refresh').classList.toggle('spin', on);
  if (!on && $('#ptr').classList.contains('spin')) ptrHide();
}

/* ---------- Ziehen zum Aktualisieren ---------- */
// Installierte PWAs haben unter Android kein eigenes Pull-to-Refresh; daher selbst umgesetzt.
const PTR_TRIGGER = 64;  // px Zugweg (gedämpft) bis zum Auslösen
const PTR_MAX = 96;

function ptrShow(dist) {
  const ind = $('#ptr');
  ind.style.transform = `translate(-50%, ${dist - 48}px)`;
  ind.style.opacity = String(Math.min(dist / PTR_TRIGGER, 1));
  ind.firstElementChild.style.transform = `rotate(${dist * 4}deg)`;
  ind.classList.toggle('ready', dist >= PTR_TRIGGER);
}
function ptrHide() {
  const ind = $('#ptr');
  ind.classList.remove('drag', 'ready', 'spin');
  ind.style.transform = '';
  ind.style.opacity = '';
}

function initPullToRefresh() {
  const ind = $('#ptr');
  let y0 = null, x0 = 0, dist = 0;
  const cancel = () => { y0 = null; dist = 0; if (!ind.classList.contains('spin')) ptrHide(); };

  window.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || window.scrollY > 0 || !state.loc || state.loading || $('#search').open) return;
    y0 = e.touches[0].clientY;
    x0 = e.touches[0].clientX;
    dist = 0;
  }, { passive: true });

  window.addEventListener('touchmove', (e) => {
    if (y0 == null) return;
    if (e.touches.length > 1) { cancel(); return; } // Zwei-Finger-Geste (Zoom)
    const dy = e.touches[0].clientY - y0;
    const dx = Math.abs(e.touches[0].clientX - x0);
    // Nach oben, seitlich (z. B. Diagramm) oder Seite scrollt bereits → kein Pull
    if (dy <= 0 || window.scrollY > 0 || (dist === 0 && dx > dy)) { cancel(); return; }
    dist = Math.min(PTR_MAX, dy * 0.5);
    ind.classList.add('drag');
    ptrShow(dist);
  }, { passive: true });

  const end = () => {
    if (y0 == null) return;
    const fire = dist >= PTR_TRIGGER && !state.loading;
    y0 = null;
    ind.classList.remove('drag');
    if (!fire) { cancel(); return; }
    ptrShow(PTR_TRIGGER);
    ind.classList.add('spin');
    refresh(true);
  };
  window.addEventListener('touchend', end);
  window.addEventListener('touchcancel', () => { if (y0 != null) { y0 = null; cancel(); } });
}

/* ---------- Standort ---------- */
const round2 = (v) => Math.round(v * 100) / 100; // ~1 km: genügt fürs Wetter, schont Privatsphäre

function setLoc(loc) {
  const changed = !sameLoc(loc, state.loc);
  state.loc = loc;
  store.set(K.loc, loc);
  if (!loc.gps) addRecent(loc);
  if (changed) { state.data = null; state.fetchedAt = 0; state.view = 'today'; state.day = null; state.warnings = []; state.warnFailed = false; state.warnAt = 0; state.air = null; state.airFailed = false; state.airAt = 0; }
  render();
  refresh(true);
}

function locate({ silent = false } = {}) {
  if (!('geolocation' in navigator)) {
    if (!silent) setStatus('Standortbestimmung wird nicht unterstützt. Bitte Ort suchen.', true);
    return;
  }
  if (!silent) setStatus('Standort wird bestimmt …');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const loc = { name: 'Mein Standort', sub: '', lat: round2(pos.coords.latitude), lon: round2(pos.coords.longitude), gps: true };
      if (silent && sameLoc(loc, state.loc)) return;
      setLoc(loc);
    },
    (err) => {
      if (silent) return;
      setStatus(err.code === 1
        ? 'Standortzugriff verweigert. Bitte in den Browser-Einstellungen erlauben oder Ort suchen.'
        : 'Standort konnte nicht ermittelt werden. Bitte Ort suchen.', true);
    },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 15 * 60 * 1000 },
  );
}

/** Bei GPS-Standort still nachführen, aber nur wenn die Berechtigung schon erteilt ist (kein Dialog beim Start). */
async function trackGps() {
  if (!state.loc?.gps || !navigator.permissions) return;
  try {
    const p = await navigator.permissions.query({ name: 'geolocation' });
    if (p.state === 'granted') locate({ silent: true });
  } catch { /* nicht unterstützt */ }
}

function addRecent(loc) {
  const list = (store.get(K.recent) || []).filter((x) => !sameLoc(x, loc));
  list.unshift({ name: loc.name, sub: loc.sub, lat: loc.lat, lon: loc.lon });
  store.set(K.recent, list.slice(0, 6));
}

/* ---------- Zusammenfassung in Klartext ---------- */
// Open-Meteo: Niederschlag und -wahrscheinlichkeit beziehen sich auf die VORANGEHENDE Stunde.
function wetAt(h, i) {
  const mm = h.precipitation?.[i] ?? 0;
  const p = h.precipitation_probability?.[i];
  return mm >= 0.1 && (p == null || p >= 30);
}
function precipKind(h, is) {
  if (is.some((i) => THUNDER.has(h.weather_code[i]))) return 'Gewitter';
  if (is.some((i) => SNOW.has(h.weather_code[i]))) return 'Schnee';
  return 'Regen';
}

function summary(d, idx, dayMode) {
  const h = d.hourly;
  const parts = [];
  const wet = idx.filter((i) => wetAt(h, i));

  // Niederschlag mit geringer Wahrscheinlichkeit (typisch für spätere Tage) nicht als „trocken“ verschweigen.
  const maybe = idx.filter((i) => (h.precipitation?.[i] ?? 0) >= 0.1);
  if (!wet.length && maybe.length) {
    const total = maybe.reduce((a, i) => a + (h.precipitation[i] || 0), 0);
    const amt = total >= 0.3 ? ` (ca. ${mmTot(total)} mm)` : '';
    const k = precipKind(h, maybe);
    parts.push(`Überwiegend trocken, zeitweise ${k === 'Gewitter' ? 'Gewitter' : 'leichter ' + k} möglich${amt}.`);
  } else if (!wet.length) {
    parts.push(dayMode ? 'Den ganzen Tag trocken.' : 'Die nächsten 24 Stunden bleibt es trocken.');
  } else {
    const kind = precipKind(h, wet);
    const total = wet.reduce((a, i) => a + (h.precipitation[i] || 0), 0);
    const amt = total >= 0.3 ? ` (ca. ${mmTot(total)} mm)` : '';
    const a = idx.indexOf(wet[0]);
    let b = a;
    while (b + 1 < idx.length && wetAt(h, idx[b + 1])) b++;
    const more = wet.length > b - a + 1 ? ', später erneut' : '';
    const startH = hourOf(h.time[idx[a]], 1);
    const endH = hourOf(h.time[idx[b]]);
    if (a === 0 && b === idx.length - 1) parts.push(dayMode ? `Den ganzen Tag ${kind}${amt}.` : `${kind} hält an${amt}.`);
    else if (a === 0) parts.push(`${kind} bis etwa ${endH} Uhr${more}${amt}.`);
    else if (dayMode) parts.push(`${kind} etwa ${startH}–${endH} Uhr${more}${amt}.`);
    else parts.push(`Trocken bis etwa ${startH} Uhr, dann ${kind}${more}${amt}.`);

    const wetTemps = wet.map((i) => h.temperature_2m[i]).filter((v) => v != null);
    if (kind !== 'Schnee' && wetTemps.length && Math.min(...wetTemps) <= 1) parts.push('Glättegefahr möglich.');
  }

  const gust = Math.max(...idx.map((i) => h.wind_gusts_10m?.[i] ?? 0));
  if (gust >= 60) parts.push(`Sturmböen bis ${r0(gust)} km/h.`);
  else if (gust >= 45) parts.push(`Windböen bis ${r0(gust)} km/h.`);

  if (!dayMode) {
    const ti = todayIndex(d);
    const mx = d.daily.temperature_2m_max;
    if (mx[ti] != null && mx[ti + 1] != null) {
      const diff = Math.round(mx[ti + 1] - mx[ti]);
      if (Math.abs(diff) >= 3) parts.push(`Morgen ${Math.abs(diff)}° ${diff > 0 ? 'wärmer' : 'kälter'} als heute.`);
    }
  }
  return parts.join(' ');
}

/* ---------- Temperaturfarben ---------- */
// Tagesbalken: bis T_KALT rein blau, ab T_WARM rein orange, dazwischen Übergang
const T_KALT = 5, T_WARM = 18;

/* ---------- Rendering ---------- */
function setStatus(text, warn = false) {
  const s = $('#status');
  s.textContent = text;
  s.classList.toggle('warn', warn);
}

function render() {
  const has = !!state.loc;
  $('#empty').hidden = has;
  $('#place-name').textContent = has ? state.loc.name : '–';
  const d = state.data;
  $('#tabs').hidden = !d;
  renderTabs();
  if (!d) {
    $('#panel-today').hidden = true;
    $('#panel-list').hidden = true;
    $('#panel-air').hidden = true;
    $('#day-panel').replaceChildren();
    $('#panel-list').replaceChildren();
    $('#notices').hidden = true;
    return;
  }

  renderCurrent(d);
  renderNotices(d);
  const stamp = fmtStamp.format(new Date(state.fetchedAt));
  if (state.offline) setStatus(`Offline – zeige Daten vom ${stamp}`, true);
  else setStatus(`Aktualisiert ${fmtTime.format(new Date(state.fetchedAt))}${state.loc.sub ? ' · ' + state.loc.sub : ''}`);

  renderToday(d);
  renderWear(d);
  renderList(d);
  renderAir(d);
}

/* ---------- Tabs: Heute | 7 Tage | 15 Tage ---------- */
const VIEW_DAYS = { d7: 7, d15: 15 };

function renderTabs() {
  const today = state.view === 'today';
  document.querySelectorAll('.tabs [role="tab"]').forEach((b) => {
    const sel = b.dataset.view === state.view;
    b.setAttribute('aria-selected', String(sel));
    b.tabIndex = sel ? 0 : -1;
  });
  const has = !!state.data;
  const list = !!VIEW_DAYS[state.view];
  $('#panel-today').hidden = !has || !today;
  $('#panel-list').hidden = !has || !list;
  $('#panel-air').hidden = !has || state.view !== 'air';
  if (list) $('#panel-list').setAttribute('aria-labelledby', `tab-${state.view}`);
}

function setView(v) {
  if (v !== 'today' && v !== 'air' && !VIEW_DAYS[v]) return;
  if (v === state.view) return;
  // Tabs angeheftet (Seite weit gescrollt) → an den Anfang, damit der neue Inhalt oben beginnt.
  // Vor render() prüfen: danach ist die Seite evtl. kürzer und die Scrollposition schon verschoben.
  const stuck = $('#tabs').getBoundingClientRect().top <= 1;
  state.view = v;
  state.day = null;
  render();
  if (stuck) window.scrollTo({ top: 0 });
}

/** Zurück zum Standard-Tab „Heute“ (Start, Ortswechsel, Rückkehr aus dem Hintergrund). */
function resetToToday() {
  if (state.view === 'today' && !state.day) return;
  state.view = 'today';
  state.day = null;
  render();
  window.scrollTo({ top: 0 });
}

function initTabs() {
  const tabs = [...document.querySelectorAll('.tabs [role="tab"]')];
  tabs.forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
  // Pfeiltasten wechseln zwischen den Tabs (WAI-ARIA-Tabmuster)
  $('#tabs').addEventListener('keydown', (e) => {
    const i = tabs.findIndex((b) => b.dataset.view === state.view);
    let j = null;
    if (e.key === 'ArrowRight') j = (i + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') j = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = tabs.length - 1;
    if (j == null) return;
    e.preventDefault();
    setView(tabs[j].dataset.view);
    tabs[j].focus();
  });
}

/** Vergleich mit gestern zur selben Uhrzeit, auf die angezeigten ganzen Grad gerundet. */
function yesterdayCmp(d) {
  const key = new Date(Date.parse(`${locNowKey(d)}:00Z`) - 86400000).toISOString().slice(0, 13);
  const i = d.hourly.time.findIndex((t) => t.startsWith(key));
  const then = d.hourly.temperature_2m[i];
  const now = d.current.temperature_2m;
  if (i < 0 || then == null || now == null) return '';
  const diff = Math.round(now) - Math.round(then);
  if (diff === 0) return '(gleiche Temperatur wie gestern um diese Zeit)';
  return `(${Math.abs(diff)}° ${diff > 0 ? 'wärmer' : 'kälter'} als gestern um diese Zeit)`;
}

function renderCurrent(d) {
  const c = d.current;
  $('#cur-place').textContent = state.loc.name;
  // Wetterillustration als Hintergrund der Karte (passend zum aktuellen Wetter, Tag/Nacht)
  const art = icon(c.weather_code, c.is_day);
  art.setAttribute('class', 'wi art');
  $('#cur-art').replaceChildren(art);
  $('#cur-temp').textContent = deg(c.temperature_2m);
  $('#cur-cmp').textContent = yesterdayCmp(d);
  $('#cur-text').textContent = `${wxText(c.weather_code)} · Gefühlt ${deg(c.apparent_temperature)}`;
  const ti = todayIndex(d);
  const mx = d.daily.temperature_2m_max?.[ti], mn = d.daily.temperature_2m_min?.[ti];
  $('#cur-range').textContent = mx != null && mn != null ? `Heute max. ${deg(mx)} · min. ${deg(mn)}` : '';
  // Niederschlagswahrscheinlichkeit der laufenden Stunde (Stundenwert gilt für die VORANGEHENDE Stunde → nächster Zeitstempel)
  const hi = nowHourIndex(d) + 1;
  const prob = d.hourly.precipitation_probability?.[hi];
  const stat = (lbl, val, sub) => {
    const s = el('div', 'stat');
    s.append(el('span', 'lbl', lbl), el('span', 'val', val));
    if (sub) s.append(el('span', 'sub', sub));
    return s;
  };
  $('#cur-stats').replaceChildren(
    stat('Wind', `${r0(c.wind_speed_10m)} km/h`, c.wind_gusts_10m >= 40 ? `Böen ${r0(c.wind_gusts_10m)} km/h` : null),
    stat('Luftfeuchte', `${r0(c.relative_humidity_2m)} %`),
    stat('Niederschlag', prob != null ? `${r0(prob)} %` : '–'),
  );
}

/* ---------- Icons für Kleidung und Auto-Check ---------- */
// Farbige Inline-SVGs im 24er-Raster; Farben über .f-* (Füllung) und .s-* (Linie) in style.css.
const SLEEVE = 'M8.5 3 4.5 5 2 18.5l3 .5 2-8.5V21h10V10.5l2 8.5 3-.5L19.5 5l-4-2c-.6 1.6-1.9 2.5-3.5 2.5S9.1 4.6 8.5 3z';
const TRIANGLE = 'M12 3 22 20.5H2z';
const CAR = 'M3 17V13.5l2-4.5a2 2 0 0 1 1.8-1.2h10.4a2 2 0 0 1 1.8 1.2l2 4.5V17a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z';
const P = (d, cls) => ['path', { d }, cls];
const CI = {
  tshirt: [P('M8.5 3 3 6l2 4.5 2.5-1.2V21h9V9.3l2.5 1.2L21 6l-5.5-3c-.6 1.6-1.9 2.5-3.5 2.5S9.1 4.6 8.5 3z', 'f-orange')],
  longsleeve: [P(SLEEVE, 'f-hellorange')],
  sweater: [P(SLEEVE, 'f-rot'), P('M7 18.5h10', 's-weiss')],
  jacket: [P(SLEEVE, 'f-gruen'), P('M12 5.6V21', 's-weiss')],
  puffer: [P(SLEEVE, 'f-hblau'), P('M7 10.5h10M7 14h10M7 17.5h10', 's-weiss')],
  thick: [P(SLEEVE, 'f-blau'), P('M7 10.5h10M7 14h10M7 17.5h10M12 5.6V21', 's-weiss')],
  thermo: [P('M7 3h10l-.8 18h-3.4L12 10l-.8 11H7.8z', 'f-wolke')],
  shorts: [P('M5 4h14l1.2 12.5h-6.4L12 10l-1.8 6.5H3.8z', 'f-hblau')],
  beanie: [P('M4.5 17a7.5 7.5 0 0 1 15 0z', 'f-rot'), ['rect', { x: 3.5, y: 16, width: 17, height: 4.5, rx: 1.5 }, 'f-rot'],
    P('M6 18.2h12', 's-weiss'), ['circle', { cx: 12, cy: 7.5, r: 2.2 }, 'f-gelb']],
  gloves: [P('M9 17v-4.4l-2.4-2.4a1.6 1.6 0 0 1 2.3-2.3l.6.6V6.5a3.5 3.5 0 0 1 7 0V17z', 'f-orange'),
    ['rect', { x: 8.5, y: 16.5, width: 8, height: 4.5, rx: 1 }, 'f-braun']],
  scarf: [P('M5 6.5C5 5 6.5 4 12 4s7 1 7 2.5V9c0 1-1.5 2-7 2s-7-1-7-2z', 'f-rot'), P('M13 10h4l1 10h-4z', 'f-rot'),
    P('M14.2 14h3.4M14.6 17h3.4', 's-weiss')],
  socks: [P('M9 3h6v9.5l3.2 3a2.8 2.8 0 0 1-3.9 4l-5.3-4.8z', 'f-gelb'), P('M9.5 6.5h5', 's-rot')],
  boots: [P('M6 3h7v10.5l5.5 2.3A2.5 2.5 0 0 1 20 18v2H6z', 'f-braun'), P('M6 20.5h14', 's-dunkel')],
  umbrella: [P('M2.5 12.5a9.5 9.5 0 0 1 19 0z', 'f-blau'), P('M12 12.5v6.2a2 2 0 0 1-4 0M12 3V1.8', 's-dunkel')],
  hood: [P('M7.4 7 4.5 8 2 19.5l3 .5 2-7.5V21h10v-8.5l2 7.5 3-.5L19.5 8l-2.9-1z', 'f-gelb'),
    P('M12 1.8a4.8 4.8 0 0 0-4.8 4.8V9h9.6V6.6A4.8 4.8 0 0 0 12 1.8z', 'f-gelb'),
    P('M12 4a2.5 2.5 0 0 0-2.5 2.5V9h5V6.5A2.5 2.5 0 0 0 12 4z', 'f-weiss'), P('M12 11v10', 's-dunkel')],
  sunglasses: [P('M2 9h8v2.5A3.5 3.5 0 0 1 6.5 15h-1A3.5 3.5 0 0 1 2 11.5zM14 9h8v2.5a3.5 3.5 0 0 1-3.5 3.5h-1a3.5 3.5 0 0 1-3.5-3.5z', 'f-dunkel'),
    P('M10 10.2c1.3-.8 2.7-.8 4 0', 's-dunkel')],
  sunscreen: [P('M7.5 8h9l-1.5 13h-6z', 'f-gelb'), ['rect', { x: 9.5, y: 3.5, width: 5, height: 4.5, rx: 1 }, 'f-orange'],
    ['circle', { cx: 12, cy: 14, r: 2 }, 'f-orange']],
  cap: [P('M4 15.5a8 8 0 0 1 16 0z', 'f-hblau'), ['rect', { x: 2.5, y: 15, width: 19, height: 2.6, rx: 1.3 }, 'f-blau']],
  layers: [P('M12 3 21 8l-9 5-9-5z', 'f-blau'), P('M3.5 12 12 16.7 20.5 12', 's-hblau'), P('M3.5 16 12 20.7 20.5 16', 's-wolke')],
  // Auto-Check
  ice: [P('M12 2v20M3.3 7l17.4 10M3.3 17 20.7 7M9.5 3.8 12 6l2.5-2.2M9.5 20.2 12 18l2.5 2.2', 's-eis')],
  car: [P(CAR, 'f-blau'), P('M6.3 12.3l1.3-3h8.8l1.3 3z', 'f-weiss'),
    ['circle', { cx: 7.5, cy: 18, r: 2 }, 'f-dunkel'], ['circle', { cx: 16.5, cy: 18, r: 2 }, 'f-dunkel']],
  carsnow: [P(CAR, 'f-blau'), P('M6.3 12.3l1.3-3h8.8l1.3 3z', 'f-weiss'),
    ['circle', { cx: 7.5, cy: 18, r: 2 }, 'f-dunkel'], ['circle', { cx: 16.5, cy: 18, r: 2 }, 'f-dunkel'],
    P('M5.8 7.8c-.3-1.4.9-2.6 2.3-2.3.5-1.2 2-1.8 3.2-1.2 1-.9 2.7-.8 3.5.3 1.4-.2 2.7.9 2.9 2.4.2.3.2.6.1.8z', 'f-weiss s-eis')],
  warn: [P(TRIANGLE, 'f-warn'), P('M12 9.5v5.3', 's-weiss'), ['circle', { cx: 12, cy: 17.6, r: 1.2 }, 'f-weiss']],
  danger: [P(TRIANGLE, 'f-gefahr'), P('M12 9.5v5.3', 's-weiss'), ['circle', { cx: 12, cy: 17.6, r: 1.2 }, 'f-weiss']],
  fog: [P('M4 8h16M2 12h20M4 16h16M7 20h10', 's-grau')],
};
function cicon(key) {
  const svg = sv('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, 'ci');
  for (const [tag, attrs, cls] of CI[key] || []) svg.append(sv(tag, attrs, cls));
  return svg;
}
/** Listeneintrag mit Icon und Text. */
function iconItem(k, text) {
  const li = el('li');
  li.append(cicon(k), el('span', null, text));
  return li;
}

/* ---------- Anzieh-Berater ---------- */
// Kälteempfinden verschiebt die Schwellen: „friere schnell“ rechnet 4° kälter, „mir ist schnell warm“ 4° wärmer.
const FEEL = [
  { id: 'cold', label: 'Friere schnell', off: -4 },
  { id: 'normal', label: 'Normal', off: 0 },
  { id: 'warm', label: 'Mir ist schnell warm', off: 4 },
];
const feelPref = () => FEEL.find((f) => f.id === store.get(K.feel)) || FEEL[1];
const FREEZE = new Set([56, 57, 66, 67]);

/** Zeitraum für die Empfehlung: ab jetzt bis 21 Uhr, mindestens 4 und höchstens 15 Stunden. */
function wearHours(d) {
  const h = d.hourly;
  const end = `${locNowKey(d).slice(0, 10)}T21`;
  const idx = [];
  // Stundenwerte ab der nächsten vollen Stunde (Niederschlag gilt für die Stunde davor = laufende Stunde)
  for (let i = nowHourIndex(d) + 1; i < h.time.length && idx.length < 15; i++) {
    if (idx.length >= 4 && h.time[i].slice(0, 13) > end) break;
    idx.push(i);
  }
  return idx;
}

/*
 * Kleidungsstufen nach gefühlter Temperatur t der kühlsten Stunde (inkl. Kälteempfinden), in 4°-Schritten,
 * damit „friere schnell“ / „mir ist schnell warm“ (±4°) die Empfehlung sichtbar verschiebt.
 */
const WEAR_TOPS = [
  { min: 25, items: [['tshirt', 'T-Shirt'], ['shorts', 'Kurze Hose']] },
  { min: 20, items: [['tshirt', 'T-Shirt'], ['shorts', 'Kurze oder leichte Hose']] },
  { min: 16, items: [['longsleeve', 'Langarmshirt oder T-Shirt mit dünner Jacke']] },
  { min: 12, items: [['sweater', 'Pullover'], ['jacket', 'Leichte Jacke']] },
  { min: 8, items: [['jacket', 'Übergangsjacke'], ['sweater', 'Pullover']] },
  { min: 4, items: [['puffer', 'Winterjacke']] },
  { min: -2, items: [['puffer', 'Winterjacke'], ['sweater', 'Pullover oder Fleece darunter']] },
  { min: -8, items: [['thick', 'Dicke Winterjacke'], ['sweater', 'Fleece darunter']] },
  { min: -Infinity, items: [['thick', 'Dicke Winterjacke'], ['sweater', 'Fleece darunter'], ['thermo', 'Thermo-Unterwäsche']] },
];

/** Regelbasierte Kleidungsempfehlung. Liefert {items: [[icon, text]], why, span} oder null. */
function wearAdvice(d) {
  const h = d.hourly;
  const idx = wearHours(d);
  if (!idx.length) return null;
  const feels = [d.current.apparent_temperature, ...idx.map((i) => h.apparent_temperature[i])].filter((v) => v != null);
  if (!feels.length) return null;
  const lo = Math.min(...feels), hi = Math.max(...feels);
  const off = feelPref().off;
  const t = lo + off; // maßgeblich ist die kühlste Stunde
  const items = [];
  const add = (k, text) => { if (!items.some((x) => x[1] === text)) items.push([k, text]); };

  WEAR_TOPS.find((s) => t >= s.min).items.forEach(([k, text]) => add(k, text));
  if (t < 6) add('beanie', 'Mütze');
  if (t < -5) add('gloves', 'Gefütterte Handschuhe');
  else if (t < 4) add('gloves', 'Handschuhe');
  if (t < 2) add('scarf', 'Schal');
  if (t < -2) add('socks', 'Warme Socken');
  if (hi - lo >= 8) add('layers', 'Zwiebellook');

  const wet = idx.filter((i) => wetAt(h, i));
  const mm = wet.reduce((a, i) => a + (h.precipitation[i] || 0), 0);
  const gust = Math.max(0, ...idx.map((i) => h.wind_gusts_10m?.[i] ?? 0));
  const why = [`Gefühlt ${deg(lo)} bis ${deg(hi)}`];
  if (off) why.push(`für dich wie ${deg(t)}`);
  let shoes = t < -4 ? 'Gefütterte Schuhe' : null;
  if (wet.length) {
    const kind = precipKind(h, wet);
    const freezing = wet.some((i) => FREEZE.has(h.weather_code[i]));
    if (kind === 'Schnee' || freezing) { shoes = 'Winterschuhe mit Profil'; add('hood', 'Jacke mit Kapuze'); }
    else if (gust >= 40) add('hood', 'Regenjacke mit Kapuze'); // Schirm bei starken Böen unbrauchbar
    else if (mm < 0.5) add('hood', 'Jacke mit Kapuze');
    else add('umbrella', 'Regenschirm');
    if (kind !== 'Schnee' && !freezing && mm >= 3) shoes = shoes ? 'Gefütterte, wasserfeste Schuhe' : 'Wasserfeste Schuhe';
    why.push(`${kind} ab ca. ${hourOf(h.time[wet[0]], 1)} Uhr${mm >= 0.3 ? ` (${mmTot(mm)} mm)` : ''}`);
  } else if (Math.max(0, ...idx.map((i) => h.precipitation_probability?.[i] ?? 0)) >= 40) {
    add('umbrella', 'Knirps für alle Fälle');
    why.push('Schauer möglich');
  }
  if (shoes) add('boots', shoes);
  if (gust >= 40) why.push(`Böen bis ${r0(gust)} km/h${wet.length && !items.some((x) => x[0] === 'umbrella') ? ', zu windig für Schirm' : ''}`);

  const uv = Math.max(0, ...idx.map((i) => (h.is_day[i] ? h.uv_index?.[i] ?? 0 : 0)));
  if (uv >= 3) { add('sunglasses', 'Sonnenbrille'); add('sunscreen', 'Sonnencreme'); }
  if (uv >= 6) add('cap', 'Kopfbedeckung');
  if (uv >= 3) why.push(`UV bis ${r0(uv)}`);

  const last = idx[idx.length - 1];
  const endH = hourOf(h.time[last]);
  const span = h.time[last].slice(0, 10) === locNowKey(d).slice(0, 10) && endH >= 21
    ? `Bis ${endH} Uhr` : `Nächste ${idx.length} Stunden`;
  return { items, why: why.join(' · '), span };
}

function renderWear(d) {
  const box = $('#wear');
  const a = wearAdvice(d);
  if (!a) { box.replaceChildren(el('p', 'note', 'Keine Daten für eine Empfehlung.')); return; }
  const head = el('p', 'wear-why');
  head.append(el('strong', null, `${a.span}: `), a.why);
  const ul = el('ul', 'wear-items');
  ul.setAttribute('aria-label', 'Empfohlene Kleidung');
  a.items.forEach(([k, text]) => ul.append(iconItem(k, text)));
  // Kälteempfinden als Umschalter (gespeichert)
  const pref = feelPref();
  const grp = el('div', 'seg');
  grp.setAttribute('role', 'group');
  grp.setAttribute('aria-label', 'Kälteempfinden');
  FEEL.forEach((f) => {
    const b = el('button', null, f.label);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(f.id === pref.id));
    b.addEventListener('click', () => { store.set(K.feel, f.id); renderWear(state.data); $('.seg [aria-pressed="true"]')?.focus(); });
    grp.append(b);
  });
  box.replaceChildren(head, ul, grp);
}

/* ---------- Morgen-Check fürs Auto ---------- */
/** Abends (ab 15 Uhr) für morgen früh, frühmorgens (bis 9 Uhr) für heute. Nacht = ab 20 Uhr bzw. jetzt. */
function carNotice(d) {
  const h = d.hourly;
  const nowK = locNowKey(d);
  const today = nowK.slice(0, 10);
  const hour = Number(nowK.slice(11, 13));
  let day, from, label;
  if (hour < 9) {
    // Nacht ab 20 Uhr des Vortags: Frost von vor ein paar Stunden kann die Scheiben noch vereist haben
    day = today;
    from = `${new Date(Date.parse(`${today}T00:00Z`) - 86400000).toISOString().slice(0, 10)}T20`;
    label = 'heute früh';
  }
  else if (hour >= 15) {
    day = d.daily.time[todayIndex(d) + 1];
    if (!day) return null;
    from = nowK > `${today}T20` ? nowK : `${today}T20`;
    label = 'morgen früh';
  } else return null;
  const morningFrom = `${day}T06` > nowK ? `${day}T06` : nowK, to = `${day}T09`;
  const night = [], morning = [];
  h.time.forEach((t, i) => {
    const k = t.slice(0, 13);
    if (k > from && k <= to) night.push(i);          // Werte der Stunde VOR dem Zeitstempel
    if (k > morningFrom && k <= to) morning.push(i);
  });
  if (!morning.length) return null;
  const tmin = Math.min(...night.map((i) => h.temperature_2m[i] ?? Infinity));
  const smin = Math.min(...night.map((i) => h.soil_temperature_0cm?.[i] ?? Infinity));
  const tMorning = Math.min(...morning.map((i) => h.temperature_2m[i] ?? Infinity));
  const clear = night.some((i) => (h.weather_code[i] ?? 99) <= 1);
  const wetNight = night.filter((i) => (h.precipitation?.[i] ?? 0) >= 0.1);
  const snow = wetNight.some((i) => SNOW.has(h.weather_code[i]));
  const freeze = night.some((i) => FREEZE.has(h.weather_code[i]));
  const fog = morning.some((i) => h.weather_code[i] === 45 || h.weather_code[i] === 48);
  const mm = wetNight.reduce((a, i) => a + (h.precipitation[i] || 0), 0);
  const items = [];

  if (freeze) items.push(['danger', 'Glatteis durch gefrierenden Regen: Fahrt wenn möglich verschieben.']);
  if (snow) items.push(['carsnow', 'Schnee vom Auto räumen: Besen einpacken, 10 Minuten mehr einplanen.']);
  const ice = tmin <= 0 || smin <= 0 || (tmin <= 3 && clear);
  if (tmin <= -5) items.push(['ice', `Scheiben stark vereist: Eiskratzer und Enteiser${snow ? '' : ', 10 Minuten mehr einplanen'}.`]);
  else if (ice) items.push(['ice', 'Scheiben kratzen einplanen: etwa 5 Minuten mehr.']);
  if (!snow && !freeze && mm >= 0.2 && (smin <= 0 || tMorning <= 0)) items.push(['warn', 'Überfrierende Nässe: Glätte auf Straßen und Brücken möglich.']);
  else if (snow) items.push(['warn', 'Schneeglätte möglich.']);
  if (fog) items.push(['fog', morning.some((i) => h.weather_code[i] === 48)
    ? 'Reifnebel: schlechte Sicht und Glätte möglich.' : 'Nebel: Abblendlicht an, mehr Abstand.']);
  if (!items.length) return null;

  const box = el('div', 'notice car');
  if (ice) box.dataset.frost = '1'; // ersetzt dann den allgemeinen Frosthinweis
  const sub = Number.isFinite(tmin) ? ` · tiefster Wert ${deg(tmin)}` : '';
  const title = el('strong');
  title.append(cicon('car'), el('span', null, `Auto-Check ${label}${sub}`));
  const ul = el('ul');
  items.forEach(([k, text]) => ul.append(iconItem(k, text)));
  box.append(title, ul);
  return box;
}

/* ---------- Pollen und Luftqualität ---------- */
// Belastungsklassen (Tagesmittel, Pollen/m³) nach MeteoSchweiz; Erle, Beifuß, Ambrosia und Olive als Näherung.
const POLLEN_INFO = {
  alder_pollen: { name: 'Erle', lim: [1, 10, 70, 250] },
  birch_pollen: { name: 'Birke', lim: [1, 11, 70, 300] },
  grass_pollen: { name: 'Gräser', lim: [1, 20, 50, 150] },
  mugwort_pollen: { name: 'Beifuß', lim: [1, 6, 15, 50] },
  ragweed_pollen: { name: 'Ambrosia', lim: [1, 6, 11, 40] },
  olive_pollen: { name: 'Olive', lim: [1, 20, 50, 200] },
};
const POLLEN_LVL = ['keine', 'gering', 'mäßig', 'stark', 'sehr stark'];
// Europäischer Luftqualitätsindex (EAQI) nach Open-Meteo-Bändern
const AQI_LVL = [
  { max: 20, name: 'Gut' }, { max: 40, name: 'Ordentlich' }, { max: 60, name: 'Mäßig' },
  { max: 80, name: 'Schlecht' }, { max: 100, name: 'Sehr schlecht' }, { max: Infinity, name: 'Extrem schlecht' },
];
const aqiLevel = (v) => AQI_LVL.findIndex((x) => v <= x.max);
const pollenLevel = (v, lim) => (v == null ? -1 : lim.filter((x) => v >= x).length);

/** Gruppiert stündliche Luftwerte nach Tag: [{iso, mean{v}, max{v}}]. */
function airDays(a) {
  const days = new Map();
  a.hourly.time.forEach((t, i) => {
    const iso = t.slice(0, 10);
    if (!days.has(iso)) days.set(iso, { iso, rows: [] });
    days.get(iso).rows.push(i);
  });
  return [...days.values()].map(({ iso, rows }) => {
    const mean = {}, max = {};
    for (const v of AIR_VARS) {
      const xs = rows.map((i) => a.hourly[v]?.[i]).filter((x) => x != null);
      mean[v] = xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
      max[v] = xs.length ? Math.max(...xs) : null;
    }
    return { iso, mean, max };
  });
}

function renderAir(d) {
  const box = $('#panel-air');
  const a = state.air;
  if (!a) {
    box.replaceChildren(el('p', 'note', state.airFailed ? 'Pollen- und Luftdaten sind gerade nicht abrufbar.' : 'Lade Pollen- und Luftdaten …'));
    return;
  }
  const today = locNowKey(d).slice(0, 10);
  const days = airDays(a).filter((x) => x.iso >= today).slice(0, 4);
  if (!days.length) {
    box.replaceChildren(el('p', 'note', 'Die gespeicherten Pollen- und Luftdaten sind veraltet. Bitte aktualisieren.'));
    return;
  }
  const out = [];
  if (state.airFailed && state.airAt) out.push(el('p', 'note', `Aktualisierung fehlgeschlagen – angezeigt: Stand ${fmtStamp.format(new Date(state.airAt))}.`));

  // Pollen: Tabelle Art × Tag
  const pol = el('section', 'sec air-sec');
  pol.append(el('h2', 'sec-title', 'Pollenflug'));
  const known = POLLEN.filter((v) => days.some((x) => x.mean[v] != null));
  if (!known.length) {
    pol.append(el('p', 'note', 'Für diesen Ort gibt es keine Pollendaten (nur Europa).'));
  } else {
    const shown = known.filter((v) => v !== 'olive_pollen' || days.some((x) => x.mean[v] >= 1));
    const any = shown.some((v) => days.some((x) => pollenLevel(x.mean[v], POLLEN_INFO[v].lim) > 0));
    if (!any) pol.append(el('p', 'note', 'Zurzeit kein Pollenflug der erfassten Arten.'));
    const tbl = el('table', 'pollen');
    const thead = el('tr');
    thead.append(el('th', null, ''));
    days.forEach((x) => { const th = el('th', null, dayLabel(d, x.iso)); th.scope = 'col'; thead.append(th); });
    tbl.append(thead);
    shown.forEach((v) => {
      const tr = el('tr');
      const th = el('th', null, POLLEN_INFO[v].name);
      th.scope = 'row';
      tr.append(th);
      days.forEach((x) => {
        const lvl = pollenLevel(x.mean[v], POLLEN_INFO[v].lim);
        const td = el('td');
        const meter = el('span', `lvl lvl-p${Math.max(lvl, 0)}`);
        for (let k = 1; k <= 4; k++) meter.append(el('i', k <= lvl ? 'on' : null));
        td.append(meter, el('small', null, lvl < 0 ? '–' : POLLEN_LVL[lvl]));
        tr.append(td);
      });
      tbl.append(tr);
    });
    pol.append(tbl);
    pol.append(el('p', 'note', 'Modellwerte (Tagesmittel), keine Messung. Hasel und Esche werden nicht erfasst.'));
  }
  out.push(pol);

  // Luftqualität: aktueller Index, Schadstoffe, Tagesmaxima
  const aq = el('section', 'sec air-sec');
  aq.append(el('h2', 'sec-title', 'Luftqualität'));
  const c = a.current;
  if (c?.european_aqi != null) {
    const lvl = aqiLevel(c.european_aqi);
    const card = el('div', 'aqi');
    const big = el('p', 'aqi-now');
    big.append(el('span', `dot aqi-${lvl}`), el('strong', null, AQI_LVL[lvl].name), el('span', 'aqi-val', ` · Index ${r0(c.european_aqi)}`));
    const stats = el('div', 'stats');
    [['Feinstaub PM2,5', c.pm2_5], ['Feinstaub PM10', c.pm10], ['Stickstoffdioxid', c.nitrogen_dioxide], ['Ozon', c.ozone]].forEach(([lbl, v]) => {
      const st = el('div', 'stat');
      st.append(el('span', 'lbl', lbl), el('span', 'val', v != null ? `${r0(v)} µg/m³` : '–'));
      stats.append(st);
    });
    card.append(big, stats);
    aq.append(card);
  }
  const ul = el('ul', 'list aqi-days');
  days.forEach((x) => {
    const v = x.max.european_aqi;
    if (v == null) return;
    const lvl = aqiLevel(v);
    const li = el('li');
    li.append(el('span', 'd', dayLabel(d, x.iso)), el('span', `dot aqi-${lvl}`), el('span', null, `${AQI_LVL[lvl].name} (max. ${r0(v)})`));
    ul.append(li);
  });
  if (ul.childElementCount) aq.append(ul);
  aq.append(el('p', 'note', 'Europäischer Luftqualitätsindex (EAQI): 0–20 gut … über 100 extrem schlecht.'));
  out.push(aq);
  box.replaceChildren(...out);
}

/* ---------- Hinweise: Warnungen, Niederschlag, Frost ---------- */
/** Ortszeit 'YYYY-MM-DDTHH:MM'; Zeitrechnung auf Ortszeit-Strings über UTC als neutrale Uhr. */
const locNowMin = (d) => new Date(Date.now() + (d.utc_offset_seconds || 0) * 1000).toISOString().slice(0, 16);
const addMin = (iso, min) => new Date(Date.parse(`${iso.slice(0, 16)}Z`) + min * 60000).toISOString().slice(0, 16);

const notice = (kind, text) => el('p', `notice ${kind}`, text);
const fmtWdLong = new Intl.DateTimeFormat('de-DE', { weekday: 'long' });

function fmtWhen(iso, tz) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const opt = { weekday: 'short', hour: '2-digit', minute: '2-digit' };
  try { return new Intl.DateTimeFormat('de-DE', { ...opt, timeZone: tz }).format(t); }
  catch { return new Intl.DateTimeFormat('de-DE', opt).format(t); }
}

function warnCard(w, d) {
  const det = el('details', `notice warn lvl-${w.level}`);
  const sum = el('summary');
  const tz = d.timezone;
  const started = Date.parse(w.onset) <= Date.now();
  const when = [
    w.onset && !started ? `ab ${fmtWhen(w.onset, tz)}` : '',
    w.expires ? `bis ${fmtWhen(w.expires, tz)}` : 'bis auf Weiteres',
  ].filter(Boolean).join(' ');
  sum.append(el('strong', null, w.headline), el('small', null, when + (w.desc ? ' · Details' : '')));
  det.append(sum);
  if (w.desc) det.append(el('p', null, w.desc));
  if (w.instr) det.append(el('p', 'instr', w.instr));
  return det;
}

const RAIN_MIN = 0.1; // mm je 15 min (Auflösung der API)
function mKind(m, sel) {
  const snow = sel.some((i) => (m.snowfall?.[i] ?? 0) > 0);
  const rain = sel.some((i) => (m.rain?.[i] ?? 0) >= RAIN_MIN);
  return snow && rain ? 'Schneeregen' : snow ? 'Schneefall' : 'Regen';
}

/** Kurzer Ausblick: nächste 2 h im 15-Minuten-Raster, danach bis 6 h stündlich. null = bleibt trocken. */
function precipNotice(d) {
  const m = d.minutely_15;
  const h = d.hourly;
  const now = locNowMin(d);
  let coarseFrom = 1;
  if (m?.time?.length && m.precipitation) {
    // Wert gilt für die 15 min VOR dem Zeitstempel → erster Zeitstempel nach „jetzt“ = laufende Viertelstunde
    const is = [];
    for (let i = 0; i < m.time.length && is.length < 8; i++) if (m.time[i] > now) is.push(i);
    if (is.length === 8) {
      coarseFrom = 3; // Stunden 1–2 deckt das 15-Minuten-Raster ab
      const wet = is.map((i) => (m.precipitation[i] ?? 0) >= RAIN_MIN);
      const first = wet.indexOf(true);
      if (first >= 0) {
        let last = first;
        while (last + 1 < is.length && wet[last + 1]) last++;
        const sel = is.slice(first, last + 1);
        const rate = Math.max(...sel.map((i) => m.precipitation[i] ?? 0)) * 4; // mm/h
        let adj = rate >= 4 ? 'Starker ' : rate < 0.5 ? 'Leichter ' : '';
        // Gewitter kennt nur der Stundencode: Stunde, in der das jeweilige 15-min-Intervall liegt
        const hourIdx = (iso) => h.time.indexOf(iso.slice(14, 16) === '00' ? `${iso.slice(0, 13)}:00` : `${addMin(iso, 60).slice(0, 13)}:00`);
        const thunder = sel.some((i) => THUNDER.has(h.weather_code[hourIdx(m.time[i])]));
        const kind = thunder ? 'Gewitter' : mKind(m, sel);
        if (thunder) adj = ''; // „das Gewitter“: kein passendes Adjektiv in der männlichen Form
        const open = last === is.length - 1; // reicht bis ans Ende des 2-h-Fensters
        const end = hhmm(m.time[is[last]]);
        if (first === 0) return open ? `${adj}${kind} hält die nächsten 2 Stunden an.` : `${adj}${kind} hört gegen ${end} auf.`;
        const start = hhmm(addMin(m.time[is[first]], -15));
        return `${adj}${kind} ab ca. ${start}${open ? '' : `, bis ca. ${end}`}.`;
      }
    }
  }
  // Grob: Stundenwerte (gelten für die Stunde VOR dem Zeitstempel)
  const h0 = nowHourIndex(d);
  for (let k = coarseFrom; k <= 6; k++) {
    const i = h0 + k;
    if (i >= h.time.length) break;
    if (!wetAt(h, i)) continue;
    const p = h.precipitation_probability?.[i];
    return `Später ${precipKind(h, [i])}: ab ca. ${hourOf(h.time[i], 1)} Uhr${p != null ? ` (${Math.round(p)} %)` : ''}.`;
  }
  return null;
}

/** Frost für die kommende Nacht (bis 10 Uhr morgens). Bodenfrost: Oberflächentemperatur ≤ 0 oder klare Nacht ≤ 3 °C. */
function frostNotice(d) {
  const h = d.hourly;
  const nowK = locNowKey(d);
  const today = nowK.slice(0, 10);
  const hour = Number(nowK.slice(11, 13));
  let from, to, label;
  if (hour < 10) { from = nowK; to = `${today}T10`; label = 'heute früh'; }
  else {
    const tomorrow = d.daily.time[todayIndex(d) + 1];
    if (!tomorrow) return null;
    // Nachtfenster ab Sonnenuntergang (sonst lösen kühle Nachmittage im Frühjahr „Nacht“-Hinweise aus)
    const dusk = str(d.daily.sunset?.[todayIndex(d)]).slice(0, 13) || `${today}T18`;
    from = nowK > dusk ? nowK : dusk;
    to = `${tomorrow}T10`;
    label = `in der Nacht zu ${fmtWdLong.format(parseDay(tomorrow))}`;
  }
  let iMin = -1, soilMin = Infinity;
  h.time.forEach((t, i) => {
    const k = t.slice(0, 13);
    if (k < from || k > to || h.temperature_2m[i] == null) return;
    if (iMin < 0 || h.temperature_2m[i] < h.temperature_2m[iMin]) iMin = i;
    const s = h.soil_temperature_0cm?.[i];
    if (s != null && s < soilMin) soilMin = s;
  });
  if (iMin < 0) return null;
  const tmin = h.temperature_2m[iMin];
  const at = `gegen ${hourOf(h.time[iMin])} Uhr`;
  if (Math.round(tmin) < 0) {
    return `${tmin <= -10 ? 'Strenger Frost' : 'Frost'} ${label}: bis ${deg(tmin)} ${at}.`;
  }
  const clear = (h.weather_code[iMin] ?? 99) <= 1;
  if (tmin <= 4 && (soilMin <= 0 || (tmin <= 3 && clear))) {
    return `Bodenfrost möglich ${label} (Luft bis ${deg(tmin)}): Reif und Glätte auf Scheiben und Wegen.`;
  }
  return null;
}

function renderNotices(d) {
  const box = $('#notices');
  const out = [];
  const now = Date.now();
  // Unlesbares Ablaufdatum: Warnung lieber zeigen als still verschlucken
  const active = state.warnings.filter((w) => !(Date.parse(w.expires) <= now));
  active.forEach((w) => out.push(warnCard(w, d)));
  if (state.warnFailed && inGermany(state.loc)) {
    out.push(notice('muted', 'Amtliche DWD-Warnungen sind gerade nicht abrufbar' +
      (active.length && state.warnAt ? ` – angezeigt: Stand ${fmtStamp.format(new Date(state.warnAt))}.` : '.')));
  }
  const pr = precipNotice(d);
  if (pr) out.push(notice('rain', pr));
  const car = carNotice(d);
  // Eigener Frosthinweis entfällt, wenn der DWD ohnehin vor Frost warnt oder der Auto-Check die Nacht abdeckt
  const fr = car?.dataset.frost || active.some((w) => w.event.includes('FROST')) ? null : frostNotice(d);
  if (fr) out.push(notice('frost', fr));
  if (car) out.push(car);
  box.replaceChildren(...out);
  box.hidden = !out.length;
}

/* ---------- Tagesablauf: Stundenstreifen und Zusammenfassung ---------- */
/** Kopfzeile mit Titel und Sonnenzeiten. */
function dayHead(title, sub) {
  const head = el('div', 'sec-sub');
  const ht = el('div');
  ht.append(el('strong', null, title), el('small', null, sub));
  head.append(ht);
  return head;
}

/** Stundenstreifen (3-h-Schritte) und Zusammenfassung; iso = null → nächste 24 Stunden ab jetzt. */
function hourBlock(d, iso) {
  const h = d.hourly;
  const start = iso ? h.time.findIndex((t) => t.startsWith(iso)) : nowHourIndex(d);
  const idx = [];
  for (let i = Math.max(start, 0); start >= 0 && i < Math.min(start + 24, h.time.length); i++) idx.push(i);
  if (!idx.length) return [el('p', 'note', 'Keine Stundenwerte für diesen Tag.')];

  // Erste Karte ab jetzt = „Jetzt“ mit Werten aus current
  const strip = el('ul', 'strip');
  idx.forEach((i, k) => {
    if (k % 3) return;
    const now = k === 0 && !iso ? d.current : null;
    const pick = (key) => now?.[key] ?? h[key]?.[i];
    const li = el('li', now ? 'slot cur' : 'slot');
    const ic = el('span', 'i');
    ic.append(icon(pick('weather_code'), pick('is_day')));
    li.append(el('span', 't', now ? 'Jetzt' : hhmm(h.time[i])), ic, el('span', 'tmp', deg(pick('temperature_2m'))));
    strip.append(li);
  });
  return [strip, el('p', 'summary', summary(d, idx, !!iso))];
}

const sunLine = (d, di) => (di >= 0 ? `Sonne ${hhmm(d.daily.sunrise[di])} – ${hhmm(d.daily.sunset[di])}` : '');

function renderToday(d) {
  $('#day-panel').replaceChildren(dayHead('Nächste 24 Stunden', sunLine(d, todayIndex(d))), ...hourBlock(d, null));
}

/* ---------- Tagesliste: 7 oder 15 Tage ---------- */
function renderList(d) {
  $('#panel-list').replaceChildren(...dayList(d, VIEW_DAYS[state.view] || 7));
}

/** Tagesliste (Zeilen als Karten) mit Trendhinweis ab Tag 8. */
function dayList(d, n) {
  const dl = d.daily;
  const from = todayIndex(d);
  const to = Math.min(from + n, dl.time.length);
  let lo = Infinity, hi = -Infinity;
  for (let i = from; i < to; i++) {
    if (dl.temperature_2m_min[i] != null) lo = Math.min(lo, dl.temperature_2m_min[i]);
    if (dl.temperature_2m_max[i] != null) hi = Math.max(hi, dl.temperature_2m_max[i]);
  }
  const span = Math.max(hi - lo, 1);
  // Farbverlauf über die ganze Skala lo..hi: Stopps bei T_KALT und T_WARM (dürfen außerhalb 0–100 % liegen)
  const pct = (t) => `${(((t - lo) / span) * 100).toFixed(1)}%`;

  const out = [];
  if (n > 7) out.push(el('p', 'note', 'Ab Tag 8 ist die Vorhersage nur ein Trend und deutlich unsicherer.'));

  const ul = el('ul', 'days');
  ul.style.setProperty('--t-kalt', pct(T_KALT));
  ul.style.setProperty('--t-warm', pct(T_WARM));
  for (let i = from; i < to; i++) {
    const iso = dl.time[i];
    const mn = dl.temperature_2m_min[i], mx = dl.temperature_2m_max[i];
    const fmn = dl.apparent_temperature_min?.[i], fmx = dl.apparent_temperature_max?.[i];
    const prob = dl.precipitation_probability_max?.[i];
    const sum = dl.precipitation_sum?.[i] ?? 0;
    const sel = state.day === iso;
    const btn = el('button', 'day' + (i - from >= 7 ? ' trend' : '') + (sel ? ' sel' : ''));
    btn.type = 'button';
    btn.dataset.iso = iso;
    btn.setAttribute('aria-expanded', String(sel));
    btn.setAttribute('aria-label', `${fmtLong.format(parseDay(iso))}: ${wxText(dl.weather_code[i])}, ${deg(mn)} bis ${deg(mx)}` +
      (fmn != null && fmx != null ? `, gefühlt ${deg(fmn)} bis ${deg(fmx)}` : '') +
      (prob != null ? `, Regenwahrscheinlichkeit ${Math.round(prob)} %` : '') +
      (sum >= 0.1 ? `, ${mm1(sum)} mm Niederschlag` : ''));

    const dd = el('span', 'd', dayLabel(d, iso));
    dd.append(el('small', null, fmtDm.format(parseDay(iso))));
    const ic = el('span', 'i');
    ic.append(icon(dl.weather_code[i]));
    const p = el('span', 'p');
    if (prob != null) {
      p.append(sv('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, 'drop'), `${Math.round(prob)} %`);
      p.firstChild.append(sv('path', { d: 'M12 3c-3 4.5-6.5 7.7-6.5 11.3a6.5 6.5 0 0 0 13 0C18.5 10.7 15 7.5 12 3z' }));
    }
    const bar = el('span', 'bar');
    const fill = el('span');
    if (mn != null && mx != null) {
      const l = (mn - lo) / span, w = Math.max((mx - mn) / span, 0.02);
      fill.style.left = `${l * 100}%`;
      fill.style.width = `${w * 100}%`;
      // Innenfläche spannt die ganze Skala, der Balken zeigt nur seinen Ausschnitt des Verlaufs
      const grad = el('i');
      grad.style.left = `${(-l / w) * 100}%`;
      grad.style.width = `${100 / w}%`;
      fill.append(grad);
    }
    bar.append(fill);
    const tt = el('span', 'tt');
    tt.append(el('span', 'lo', deg(mn)), ' / ', el('span', 'hi', deg(mx)));
    btn.append(dd, ic, p, bar, tt);
    btn.addEventListener('click', () => {
      state.day = sel ? null : iso;
      render();
      const b = document.querySelector(`.day[data-iso="${iso}"]`);
      b?.focus({ preventScroll: true });
      if (state.day) b?.parentElement.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    const li = el('li');
    li.append(btn);
    // Aufgeklappter Tag: Tagesablauf direkt unter der Karte (heute ab jetzt, sonst ab 0 Uhr)
    if (sel) {
      const det = el('div', 'day-detail');
      det.id = `det-${iso}`;
      btn.setAttribute('aria-controls', det.id);
      const isToday = i === todayIndex(d);
      det.append(dayHead(isToday ? 'Nächste 24 Stunden' : fmtLong.format(parseDay(iso)), sunLine(d, i)), ...hourBlock(d, isToday ? null : iso));
      li.append(det);
    }
    ul.append(li);
  }
  out.push(ul);
  return out;
}

/* ---------- Suche ---------- */
let searchSeq = 0;
let searchTimer = 0;

function openSearch() {
  const dlg = $('#search');
  $('#search-input').value = '';
  showRecent();
  if (!dlg.open) dlg.showModal();
  setTimeout(() => $('#search-input').focus(), 50);
}
function closeSearch() { const dlg = $('#search'); if (dlg.open) dlg.close(); }

function resultItem(loc) {
  const li = el('li');
  const b = el('button', 'res', loc.name);
  b.type = 'button';
  if (loc.sub) b.append(el('small', null, loc.sub));
  b.addEventListener('click', () => { closeSearch(); setLoc({ ...loc, gps: false }); });
  li.append(b);
  return li;
}

function showRecent() {
  const recent = store.get(K.recent) || [];
  $('#search-hint').textContent = recent.length ? 'Zuletzt verwendet' : '';
  $('#search-results').replaceChildren(...recent.map(resultItem));
}

async function doSearch(q) {
  const seq = ++searchSeq;
  if (q.length < 2) { showRecent(); return; }
  $('#search-hint').textContent = 'Suche …';
  try {
    const p = new URLSearchParams({ name: q, count: '10', language: 'de', format: 'json' });
    const res = await getJSON(`${API_GEO}?${p}`);
    if (seq !== searchSeq) return;
    const items = (res.results || [])
      .filter((x) => Number.isFinite(x.latitude) && Number.isFinite(x.longitude))
      .map((x) => ({
        name: String(x.name || ''),
        sub: [x.admin1, x.country].filter(Boolean).map(String).join(', '),
        lat: round2(x.latitude),
        lon: round2(x.longitude),
      }));
    $('#search-hint').textContent = items.length ? '' : 'Kein Ort gefunden.';
    $('#search-results').replaceChildren(...items.map(resultItem));
  } catch {
    if (seq === searchSeq) $('#search-hint').textContent = 'Suche nicht möglich – offline?';
  }
}

/* ---------- Start ---------- */
function init() {
  const cached = store.get(K.data);
  if (cached?.v === DATA_V && state.loc && sameLoc(cached.loc, state.loc) && cached.data?.hourly) {
    state.data = cached.data;
    state.fetchedAt = cached.fetchedAt || 0;
    state.warnings = Array.isArray(cached.warnings) ? cached.warnings : [];
    state.warnAt = cached.warnAt || 0;
    // Luftdaten nur übernehmen, solange sie frisch genug sind (sonst „jetzt“-Werte von vor Tagen)
    state.air = cached.air?.hourly && Date.now() - (cached.airAt || 0) < AIR_MAX_AGE_MS ? cached.air : null;
    state.airAt = cached.airAt || 0;
  }

  $('.empty-icon').replaceChildren(icon(2, 1, true));
  $('#btn-place').addEventListener('click', openSearch);
  $('#btn-locate').addEventListener('click', () => locate());
  $('#btn-refresh').addEventListener('click', () => refresh(true));
  $('#empty-locate').addEventListener('click', () => locate());
  $('#empty-search').addEventListener('click', openSearch);
  $('#search-close').addEventListener('click', closeSearch);
  $('#search-locate').addEventListener('click', () => { closeSearch(); locate(); });
  $('#search-input').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    searchTimer = setTimeout(() => doSearch(q), 300);
  });
  initTabs();
  try { localStorage.removeItem('wx.view'); } catch { /* Altlast: gemerkter Zeitraum entfällt */ }

  // Installierte App wird beim Öffnen oft nur aus dem Hintergrund geholt statt neu gestartet:
  // nach mehr als RESUME_TODAY_MS im Hintergrund wie ein Neustart behandeln → Tab „Heute“.
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') { hiddenAt = Date.now(); return; }
    if (hiddenAt && Date.now() - hiddenAt >= RESUME_TODAY_MS) resetToToday();
    hiddenAt = 0;
    refresh();
    trackGps();
    // Installierte App kommt oft aus dem Hintergrund zurück, ohne neu zu laden: Update aktiv prüfen.
    navigator.serviceWorker?.getRegistration().then((r) => r?.update()).catch(() => {});
  });
  window.addEventListener('online', () => refresh(true));
  initPullToRefresh();

  render();
  refresh();
  trackGps();

  if ('serviceWorker' in navigator) {
    // Neue Version übernimmt die Kontrolle → einmal neu laden, damit sie sofort sichtbar ist
    // (nicht beim allerersten Installieren).
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      reloaded = true;
      location.reload();
    });
    window.addEventListener('load', () =>
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {}));
  }
}

init();
