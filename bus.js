'use strict';

/*
 * Scheduled bus tracking.
 *
 * Every position shown to a visitor is derived from the published journey
 * schedule and the configured route geometry. Nothing here reads a GPS feed:
 * the server returns a timestamp and a schedule, and the browser interpolates
 * along the same distance-weighted polyline the server uses.
 *
 * Data lives in Postgres (bus_records) when DATABASE_URL is configured, and in
 * data/bus.json otherwise so the desk runs locally without a database.
 */

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { normalizePhone } = require('./public/phone');

const DEFAULT_TIMEZONE = 'Europe/London';
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const OPERATING_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const COMPANY_ID = /^cmp_[a-z0-9]{6,20}$/;
const BUS_ID = /^bus_[a-z0-9]{6,20}$/;
const ROUTE_ID = /^rte_[a-z0-9]{6,20}$/;
const STOP_ID = /^stp_[a-z0-9]{6,20}$/;
const JOURNEY_ID = /^jrn_[a-z0-9]{6,20}$/;
const IMAGE_DATA_URL = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_IMAGE_CHARS = 700_000;

const text = (value, max = 120) => String(value ?? '')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, max);

const upper = (value, max = 24) => text(value, max).toUpperCase();
const decimal = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : fallback;
};
const integer = (value, fallback, min, max) => {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
};
const flag = (value, fallback = false) => {
  if (value === undefined || value === null || value === '') return fallback;
  return value === true || value === 'true' || value === 'on' || value === 1 || value === '1';
};

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

function isTimeZone(value) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function zoneOffsetMs(timestamp, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(new Date(timestamp));
  const bag = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return Date.UTC(+bag.year, +bag.month - 1, +bag.day, +bag.hour, +bag.minute, +bag.second) - timestamp;
}

function zonedToIso(dateValue, timeValue, timeZone = DEFAULT_TIMEZONE) {
  const date = String(dateValue || '').trim();
  const time = String(timeValue || '').trim();
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(time);
  if (!dateMatch || !timeMatch || !isTimeZone(timeZone)) return null;
  const wall = Date.UTC(+dateMatch[1], +dateMatch[2] - 1, +dateMatch[3], +timeMatch[1], +timeMatch[2]);
  if (!Number.isFinite(wall)) return null;
  let stamp = wall - zoneOffsetMs(wall, timeZone);
  stamp = wall - zoneOffsetMs(stamp, timeZone);
  if (!Number.isFinite(stamp)) return null;
  return new Date(stamp).toISOString();
}

function timeZoneFor(route, journey) {
  const candidate = route?.timezone || journey?.timezone || DEFAULT_TIMEZONE;
  return isTimeZone(candidate) ? candidate : DEFAULT_TIMEZONE;
}

function isoOrNull(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function zonedDate(value, timeZone = DEFAULT_TIMEZONE) {
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime()) || !isTimeZone(timeZone)) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(instant);
  const bag = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${bag.year}-${bag.month}-${bag.day}`;
}

function zonedTime(value, timeZone = DEFAULT_TIMEZONE) {
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime()) || !isTimeZone(timeZone)) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hour12: false
  }).format(instant);
}

function formatZoned(value, timeZone = DEFAULT_TIMEZONE, options = {}) {
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime()) || !isTimeZone(timeZone)) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: options.weekday === false ? undefined : 'short',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(instant);
}

function zoneAbbreviation(value, timeZone = DEFAULT_TIMEZONE) {
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime()) || !isTimeZone(timeZone)) return 'UTC';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', timeZoneName: 'short'
  }).formatToParts(instant);
  return parts.find((part) => part.type === 'timeZoneName')?.value || 'UTC';
}

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

// Serialises writes for the JSON store so two admin saves cannot interleave.
function createJsonStore(file) {
  let queue = Promise.resolve();
  const read = async () => {
    try {
      const content = await fs.readFile(file, 'utf8');
      const parsed = JSON.parse(content);
      return {
        companies: [], buses: [], routes: [], stops: [], journeys: [], bookings: [], audit: [],
        ...parsed
      };
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { companies: [], buses: [], routes: [], stops: [], journeys: [], bookings: [], audit: [] };
      }
      throw error;
    }
  };
  const write = async (state) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(state, null, 2));
    await fs.rename(temporary, file);
  };
  const serial = (work) => {
    const run = queue.then(async () => {
      const state = await read();
      const result = await work(state);
      await write(state);
      return result;
    });
    queue = run.catch(() => {});
    return run;
  };

  async function clear(collection) {
    return serial((state) => {
      state[collection] = [];
    });
  }
  return {
    async clear(collection) { return clear(collection); },
    async list(collection) {
      const state = await read();
      return (state[collection] || []).slice();
    },
    async put(collection, record) {
      return serial((state) => {
        state[collection] = state[collection] || [];
        const index = state[collection].findIndex((item) => item.id === record.id);
        if (index >= 0) state[collection][index] = record;
        else state[collection].push(record);
        return record;
      });
    },
    async remove(collection, id) {
      return serial((state) => {
        state[collection] = (state[collection] || []).filter((item) => item.id !== id);
      });
    },
    async replace(collection, records) {
      return serial((state) => {
        state[collection] = records;
      });
    }
  };
}

function createPostgresStore(pool) {
  return {
    async clear(collection) {
      await pool.query('DELETE FROM bus_records WHERE collection = $1', [collection]);
    },
    async list(collection) {
      const { rows } = await pool.query(
        'SELECT payload FROM bus_records WHERE collection = $1 ORDER BY created_at ASC',
        [collection]
      );
      return rows.map((row) => row.payload);
    },
    async put(collection, record) {
      await pool.query(
        `INSERT INTO bus_records (collection, id, payload, created_at, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, $5)
         ON CONFLICT (collection, id)
         DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at`,
        [collection, record.id, JSON.stringify(record), record.createdAt || new Date().toISOString(), record.updatedAt || new Date().toISOString()]
      );
      return record;
    },
    async remove(collection, id) {
      await pool.query('DELETE FROM bus_records WHERE collection = $1 AND id = $2', [collection, id]);
    },
    async replace(collection, records) {
      for (const record of records) await this.put(collection, record);
    }
  };
}

/* ------------------------------------------------------------------ */
/* Geometry helpers                                                    */
/* ------------------------------------------------------------------ */

const EARTH_KM = 6371.0088;
const toRad = (degrees) => (degrees * Math.PI) / 180;

function distanceKm(from, to) {
  const dLat = toRad(to[0] - from[0]);
  const dLon = toRad(to[1] - from[1]);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(from[0])) * Math.cos(toRad(to[0])) * Math.sin(dLon / 2) ** 2;
  return EARTH_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function bearingBetween(from, to) {
  const dLng = toRad(to[1] - from[1]);
  const y = Math.sin(dLng) * Math.cos(toRad(to[0]));
  const x = Math.cos(toRad(from[0])) * Math.sin(toRad(to[0]))
    - Math.sin(toRad(from[0])) * Math.cos(toRad(to[0])) * Math.cos(dLng);
  return Math.round(((Math.atan2(y, x) * 180) / Math.PI + 360) % 360);
}

function validPoint(value) {
  if (!Array.isArray(value) || value.length < 2) return null;
  const lat = Number(value[0]);
  const lng = Number(value[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return [Math.round(lat * 1e6) / 1e6, Math.round(lng * 1e6) / 1e6];
}

function buildGeometry(route) {
  const points = (Array.isArray(route?.path) ? route.path : [])
    .map(validPoint)
    .filter(Boolean);
  if (points.length < 2) return null;
  const cumulative = [0];
  let totalKm = 0;
  for (let index = 1; index < points.length; index += 1) {
    totalKm += distanceKm(points[index - 1], points[index]);
    cumulative.push(totalKm);
  }
  if (!(totalKm > 0.05)) return null;
  return { points, cumulative, totalKm };
}

function positionAtKm(geometry, targetKm) {
  const { points, cumulative, totalKm } = geometry;
  const target = Math.min(totalKm, Math.max(0, targetKm));
  let index = 1;
  while (index < points.length && cumulative[index] < target) index += 1;
  if (index >= points.length) {
    const last = points[points.length - 1];
    return {
      lat: last[0],
      lng: last[1],
      bearing: bearingBetween(points[points.length - 2], last)
    };
  }
  const start = points[index - 1];
  const end = points[index];
  const span = cumulative[index] - cumulative[index - 1];
  const ratio = span > 0 ? (target - cumulative[index - 1]) / span : 0;
  return {
    lat: Math.round((start[0] + (end[0] - start[0]) * ratio) * 1e6) / 1e6,
    lng: Math.round((start[1] + (end[1] - start[1]) * ratio) * 1e6) / 1e6,
    bearing: bearingBetween(start, end)
  };
}

// Fraction along the polyline closest to a stop's coordinates.
function fractionForPoint(geometry, point) {
  if (!geometry || !point) return null;
  const scale = Math.cos(toRad(point[0]));
  let bestFraction = 0;
  let bestDistance = Infinity;
  for (let index = 1; index < geometry.points.length; index += 1) {
    const start = geometry.points[index - 1];
    const end = geometry.points[index];
    const ax = start[1] * scale;
    const ay = start[0];
    const bx = end[1] * scale;
    const by = end[0];
    const px = point[1] * scale;
    const py = point[0];
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSquared = dx * dx + dy * dy;
    let ratio = lengthSquared > 0 ? ((px - ax) * dx + (py - ay) * dy) / lengthSquared : 0;
    ratio = Math.min(1, Math.max(0, ratio));
    const x = ax + dx * ratio;
    const y = ay + dy * ratio;
    const distance = Math.hypot(x - px, y - py);
    if (distance < bestDistance) {
      bestDistance = distance;
      const segmentKm = geometry.cumulative[index] - geometry.cumulative[index - 1];
      bestFraction = (geometry.cumulative[index - 1] + segmentKm * ratio) / geometry.totalKm;
    }
  }
  return bestFraction;
}

/* ------------------------------------------------------------------ */
/* Schedule calculations                                               */
/* ------------------------------------------------------------------ */

function scheduleStatusLabel(state) {
  if (state.status === 'cancelled') return 'CANCELLED';
  if (state.status === 'invalid') return 'SCHEDULE UNAVAILABLE';
  if (state.status === 'completed') {
    return state.confirmed ? 'ARRIVAL CONFIRMED' : 'SCHEDULE COMPLETE · AWAITING CONFIRMATION';
  }
  if (state.status === 'in_transit') return state.delayed ? 'IN TRANSIT · DELAYED' : 'IN TRANSIT';
  return state.delayed ? 'SCHEDULED · DELAYED' : 'SCHEDULED';
}

function stopScheduleFor(journey, route, stops) {
  const byId = new Map(stops.map((stop) => [stop.id, stop]));
  const ordered = (route.stopIds || []).map((id) => byId.get(id)).filter(Boolean);
  const stored = new Map((journey.stopTimes || []).map((entry) => [entry.stopId, entry]));
  return ordered.map((stop) => {
    const entry = stored.get(stop.id) || {};
    return {
      stop,
      arrivalAt: isoOrNull(entry.arrivalAt),
      departureAt: isoOrNull(entry.departureAt)
    };
  });
}

function computeJourneyState({ journey, company, bus, route, stops = [], now = Date.now() }) {
  const geometry = buildGeometry(route);
  const departureMs = Date.parse(journey.departureAt);
  const arrivalMs = Date.parse(journey.arrivalAt);
  const base = {
    id: journey.id,
    code: journey.code,
    companyId: journey.companyId,
    busId: journey.busId,
    routeId: journey.routeId,
    origin: journey.origin,
    destination: journey.destination,
    departureAt: journey.departureAt,
    arrivalAt: journey.arrivalAt,
    scheduledArrivalAt: journey.scheduledArrivalAt || journey.arrivalAt,
    publicVisible: journey.publicVisible !== false,
    confirmed: Boolean(journey.confirmedArrivalAt),
    confirmedArrivalAt: journey.confirmedArrivalAt || null,
    delayMinutes: Number(journey.delayMinutes) || 0,
    delayReason: journey.delayReason || '',
    delayed: Boolean(journey.delayed) || Number(journey.delayMinutes) > 0,
    timezone: timeZoneFor(route, journey),
    company: company ? {
      id: company.id, name: company.name, code: company.code, logo: company.logo || '',
      phone: company.phone || '', email: company.email || '', address: company.address || '',
      website: company.website || '', active: company.active !== false
    } : null,
    bus: bus ? {
      id: bus.id, code: bus.code, registration: bus.registration, type: bus.type,
      capacity: bus.capacity, image: bus.image || '', availability: bus.availability,
      active: bus.active !== false
    } : null,
    route: route ? {
      id: route.id, code: route.code, name: route.name,
      distanceKm: route.distanceKm, durationMin: route.durationMin,
      operatingDays: route.operatingDays || [], operatingStart: route.operatingStart,
      operatingEnd: route.operatingEnd, timezone: timeZoneFor(route, journey)
    } : null,
    serverTime: new Date(now).toISOString()
  };

  if (!geometry || !Number.isFinite(departureMs) || !Number.isFinite(arrivalMs) || arrivalMs <= departureMs) {
    return {
      ...base,
      valid: false,
      status: journey.status === 'cancelled' ? 'cancelled' : 'invalid',
      statusLabel: journey.status === 'cancelled' ? 'CANCELLED' : 'SCHEDULE UNAVAILABLE',
      progress: 0,
      progressPct: 0,
      position: geometry ? { lat: geometry.points[0][0], lng: geometry.points[0][1], bearing: 0 } : null,
      path: geometry ? geometry.points : [],
      stops: [],
      completedStops: [],
      nextStop: null,
      remainingMinutes: null,
      distanceTotalKm: geometry ? Math.round(geometry.totalKm) : 0,
      distanceTravelledKm: 0,
      stage: 'This journey does not have a usable route or schedule.'
    };
  }

  const cancelled = journey.status === 'cancelled';
  const explicitlyCompleted = journey.status === 'completed' || Boolean(journey.confirmedArrivalAt);
  let status;
  if (cancelled) status = 'cancelled';
  else if (explicitlyCompleted) status = 'completed';
  else if (now >= arrivalMs) status = 'completed';
  else if (now >= departureMs) status = 'in_transit';
  else status = 'scheduled';

  const progress = cancelled ? 0 : Math.min(1, Math.max(0, (now - departureMs) / (arrivalMs - departureMs)));
  const travelledKm = geometry.totalKm * progress;
  const position = positionAtKm(geometry, travelledKm);

  const schedule = stopScheduleFor(journey, route, stops).map((entry, index) => {
    const arrival = Date.parse(entry.arrivalAt);
    const departure = Date.parse(entry.departureAt);
    let stopStatus = 'upcoming';
    if (status === 'completed') stopStatus = 'completed';
    else if (Number.isFinite(departure) && now >= departure) stopStatus = 'completed';
    else if (Number.isFinite(arrival) && now >= arrival) stopStatus = 'current';
    const fraction = fractionForPoint(geometry, [entry.stop.lat, entry.stop.lng]);
    return {
      id: entry.stop.id,
      sequence: index + 1,
      name: entry.stop.name,
      code: entry.stop.code,
      address: entry.stop.address,
      city: entry.stop.city,
      lat: entry.stop.lat,
      lng: entry.stop.lng,
      arrivalAt: entry.arrivalAt,
      departureAt: entry.departureAt,
      status: stopStatus,
      fraction,
      distanceFromStartKm: fraction === null ? null : Math.round(geometry.totalKm * fraction * 10) / 10
    };
  });

  const upcoming = schedule.find((stop) => {
    const anchor = Date.parse(stop.arrivalAt || stop.departureAt);
    return Number.isFinite(anchor) && anchor > now;
  }) || null;
  const completedStops = schedule.filter((stop) => stop.status === 'completed');
  const remainingMinutes = Math.max(0, Math.ceil((arrivalMs - now) / MINUTE));
  const nextStop = cancelled ? null : upcoming;
  let stage;
  if (cancelled) stage = 'This journey was cancelled by the operator.';
  else if (status === 'scheduled') stage = `Awaiting departure from ${journey.origin}`;
  else if (status === 'completed') {
    stage = base.confirmed
      ? `Arrival confirmed at ${journey.destination}`
      : `Scheduled arrival time at ${journey.destination} has passed`;
  } else if (nextStop) stage = `En route to ${nextStop.name}`;
  else stage = `Approaching ${journey.destination}`;

  const state = {
    ...base,
    valid: true,
    status,
    statusLabel: '',
    progress: Math.round(progress * 10000) / 10000,
    progressPct: Math.round(progress * 1000) / 10,
    position,
    path: geometry.points,
    stops: schedule,
    completedStops,
    nextStop,
    remainingMinutes,
    distanceTotalKm: Math.round(geometry.totalKm * 10) / 10,
    distanceTravelledKm: Math.round(travelledKm * 10) / 10,
    stage
  };
  state.statusLabel = scheduleStatusLabel(state);
  return state;
}

function journeySummary(state) {
  return {
    id: state.id,
    code: state.code,
    companyId: state.companyId,
    companyName: state.company?.name || '—',
    companyLogo: state.company?.logo || '',
    busId: state.busId,
    busCode: state.bus?.code || '—',
    registration: state.bus?.registration || '—',
    vehicleType: state.bus?.type || '',
    capacity: state.bus?.capacity || null,
    routeId: state.routeId,
    routeCode: state.route?.code || '',
    routeName: state.route?.name || '',
    origin: state.origin,
    destination: state.destination,
    departureAt: state.departureAt,
    arrivalAt: state.arrivalAt,
    scheduledArrivalAt: state.scheduledArrivalAt,
    status: state.status,
    statusLabel: state.statusLabel,
    delayed: state.delayed,
    delayMinutes: state.delayMinutes,
    progressPct: state.progressPct,
    position: state.position,
    nextStopName: state.nextStop?.name || null,
    nextStopAt: state.nextStop?.arrivalAt || null,
    remainingMinutes: state.remainingMinutes,
    confirmed: state.confirmed,
    timezone: state.timezone,
    distanceTotalKm: state.distanceTotalKm,
    publicVisible: state.publicVisible
  };
}

/* ------------------------------------------------------------------ */
/* Validation helpers                                                  */
/* ------------------------------------------------------------------ */

function validatePoint(lat, lng) {
  const latitude = Number(lat);
  const longitude = Number(lng);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) return 'Latitude must be between -90 and 90.';
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) return 'Longitude must be between -180 and 180.';
  return null;
}

function cleanPath(value) {
  if (!Array.isArray(value)) return [];
  return value.map(validPoint).filter(Boolean);
}

function cleanOperatingDays(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(',');
  const days = list.map((day) => upper(day, 3)).filter((day) => OPERATING_DAYS.includes(day));
  return [...new Set(days)];
}

function normaliseClock(value, fallback = '06:00') {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value || ''));
  if (!match) return fallback;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return fallback;
  return `${match[1]}:${match[2]}`;
}

/* ------------------------------------------------------------------ */
/* Seed data                                                           */
/* ------------------------------------------------------------------ */

const SEED_STOPS = [
  ['New York · Port Authority Bus Terminal', 'NYC-PABT', '625 8th Avenue, New York, NY 10018', 'New York', 40.757, -73.9903],
  ['New Haven · Union Station', 'CT-NHV', '50 Union Avenue, New Haven, CT 06519', 'New Haven', 41.305, -72.9277],
  ['Hartford · Union Station', 'CT-HFD', '1 Union Place, Hartford, CT 06103', 'Hartford', 41.7688, -72.6817],
  ['Boston · South Station', 'MA-BOS', '700 Atlantic Avenue, Boston, MA 02110', 'Boston', 42.3519, -71.0552],
  ['Newark · Penn Station', 'NJ-EWR', '1 Raymond Plaza West, Newark, NJ 07102', 'Newark', 40.7345, -74.1646],
  ['Philadelphia · 30th Street', 'PA-PHL', '2955 Market Street, Philadelphia, PA 19104', 'Philadelphia', 39.9557, -75.1822],
  ['Baltimore · Downtown', 'MD-BAL', '211 North Charles Street, Baltimore, MD 21201', 'Baltimore', 39.2904, -76.6122],
  ['Washington · Union Station', 'DC-WAS', '50 Massachusetts Avenue NE, Washington, DC 20002', 'Washington', 38.8977, -77.0063],
  ['London · Victoria Coach Station', 'LON-VCS', '164 Buckingham Palace Road, London SW1W 9TP', 'London', 51.4933, -0.1494],
  ['Reading · Station Forecourt', 'RDG-RDG', 'Station Road, Reading RG1 1LZ', 'Reading', 51.458, -0.972],
  ['Oxford · Gloucester Green', 'OXF-GLG', 'Gloucester Green, Oxford OX1 2BU', 'Oxford', 51.754, -1.262],
  ['Bristol · Marlborough Street', 'BRS-MST', 'Marlborough Street, Bristol BS1 3NX', 'Bristol', 51.458, -2.59],
  ['Birmingham · Digbeth Coach Station', 'BHM-DGB', 'Mill Lane, Birmingham B5 6DD', 'Birmingham', 52.475, -1.888],
  ['Manchester · Chorlton Street', 'MAN-CHS', 'Chorlton Street, Manchester M1 3FY', 'Manchester', 53.4745, -2.237],
  ['Leeds · Dyer Street Coach Station', 'LDS-DYS', 'Dyer Street, Leeds LS2 8PR', 'Leeds', 53.797, -1.539],
  ['Sheffield · Pond Street Interchange', 'SHF-PND', 'Pond Street, Sheffield S1 2BD', 'Sheffield', 53.378, -1.465],
  ['Kyiv, Ukraine', 'KYV-UAH', 'Kyiv, Ukraine', 'Kyiv', 50.4501, 30.5234],
  ['Chișinău, Moldova', 'CHU', 'Chișinău, Moldova', 'Chișinău', 47.0105, 28.8634],
  ['Bucharest, Romania', 'BUH', 'Bucharest, Romania', 'Bucharest', 44.4268, 26.1025],
  ['Sofia, Bulgaria', 'SOF', 'Sofia, Bulgaria', 'Sofia', 42.6977, 23.3219],
  ['Thessaloniki, Greece', 'THE', 'Thessaloniki, Greece', 'Thessaloniki', 40.6413, 22.904],
  ['Athens, Greece', 'ATH-GRC', 'Athens, Greece', 'Athens', 37.9441, 23.7185]
];

const SEED_ROUTES = [
  {
    code: 'RT-101', name: 'New York — Boston Northeast Express', stopCodes: ['NYC-PABT', 'CT-NHV', 'CT-HFD', 'MA-BOS'],
    durationMin: 260, distanceKm: 346, companyCode: 'HUD', timezone: 'America/New_York',
    path: [[40.757, -73.9903], [40.85, -73.85], [41.0, -73.65], [41.18, -73.19], [41.305, -72.9277], [41.55, -72.75], [41.7688, -72.6817], [42.05, -72.35], [42.25, -71.8], [42.3519, -71.0552]]
  },
  {
    code: 'RT-204', name: 'New York — Washington Capital Corridor', stopCodes: ['NYC-PABT', 'NJ-EWR', 'PA-PHL', 'MD-BAL', 'DC-WAS'],
    durationMin: 280, distanceKm: 360, companyCode: 'LBT', timezone: 'America/New_York',
    path: [[40.757, -73.9903], [40.72, -74.05], [40.7345, -74.1646], [40.5, -74.35], [39.9557, -75.1822], [39.7, -75.5], [39.2904, -76.6122], [39.0, -76.8], [38.8977, -77.0063]]
  },
  {
    code: 'RT-310', name: 'London — Bristol West Country', stopCodes: ['LON-VCS', 'RDG-RDG', 'OXF-GLG', 'BRS-MST'],
    durationMin: 170, distanceKm: 190, companyCode: 'CRC', timezone: 'Europe/London',
    path: [[51.4933, -0.1494], [51.48, -0.48], [51.458, -0.972], [51.5, -1.15], [51.754, -1.262], [51.7, -1.8], [51.6, -2.2], [51.52, -2.42], [51.458, -2.59]]
  },
  {
    code: 'RT-412', name: 'London — Leeds Pennine Link', stopCodes: ['LON-VCS', 'BHM-DGB', 'MAN-CHS', 'LDS-DYS'],
    durationMin: 280, distanceKm: 320, companyCode: 'CRC', timezone: 'Europe/London',
    path: [[51.4933, -0.1494], [51.75, -0.5], [52.1, -0.9], [52.475, -1.888], [52.8, -1.95], [53.1, -2.1], [53.4745, -2.237], [53.65, -1.95], [53.797, -1.539]],
    notes: 'Provisional distance; requires verification.'
  },
  {
    code: 'ESP-01', name: 'Kyiv – Athens International Express', stopCodes: ['KYV-UAH', 'CHU', 'BUH', 'SOF', 'THE', 'ATH-GRC'],
    durationMin: 2520, distanceKm: 1594, companyCode: 'ESP', timezone: 'Europe/Kyiv',
    path: [[50.4501, 30.5234], [48.73, 29.69], [47.0105, 28.8634], [45.72, 27.48], [44.4268, 26.1025], [43.56, 24.71], [42.6977, 23.3219], [41.67, 23.11], [40.6413, 22.904], [39.29, 23.31], [37.9441, 23.7185]],
    notes: 'Provisional distance and duration; requires verification.'
  }
];

function seedLibrary() {
  const now = new Date().toISOString();
  const companies = [
    ['HUD', 'Hudson Coachways', 'HDC', '+1 (212) 555-0142', 'dispatch@hudsoncoachways.example', '625 8th Avenue, New York, NY 10018', 'hudsoncoachways.example'],
    ['LBT', 'Liberty Trailways', 'LBT', '+1 (215) 555-0187', 'reservations@libertytrailways.example', '2955 Market Street, Philadelphia, PA 19104', 'libertytrailways.example'],
    ['CRC', 'Crown & Country Coaches', 'CCC', '+44 20 7946 0182', 'travel@crownandcountry.example', '164 Buckingham Palace Road, London SW1W 9TP', 'crownandcountry.example']
  ].map(([code, name, abbreviation, phone, email, address, website]) => ({
    id: newId('cmp'),
    code,
    name,
    abbreviation,
    phone,
    email,
    address,
    website,
    logo: '',
    active: true,
    createdAt: now,
    updatedAt: now
  }));

  // Esperia Travel: international passenger transportation across Ukraine and Greece.
  companies.push({
    id: newId('cmp'),
    code: 'ESP',
    name: 'Esperia Travel',
    abbreviation: 'ESP',
    phone: '',
    email: '',
    address: '',
    website: 'https://www.esperiatravel.com/',
    logo: '',
    operatingCountries: ['Ukraine', 'Greece'],
    bookingWebsite: 'https://esperia.com.ua/en/booking',
    active: true,
    createdAt: now,
    updatedAt: now
  });

  const stops = SEED_STOPS.map(([name, code, address, city, lat, lng]) => ({
    id: newId('stp'),
    name,
    code,
    address,
    city,
    lat,
    lng,
    active: true,
    createdAt: now,
    updatedAt: now
  }));
  const stopByCode = new Map(stops.map((stop) => [stop.code, stop]));

  const routes = SEED_ROUTES.map((route) => {
    const company = companies.find((entry) => entry.code === route.companyCode);
    const ordered = route.stopCodes.map((code) => stopByCode.get(code)).filter(Boolean);
    return {
      id: newId('rte'),
      code: route.code,
      name: route.name,
      companyId: company.id,
      stopIds: ordered.map((stop) => stop.id),
      path: route.path,
      distanceKm: route.distanceKm,
      durationMin: route.durationMin,
      operatingDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
      operatingStart: '06:00',
      operatingEnd: '23:30',
      timezone: route.timezone || DEFAULT_TIMEZONE,
      active: true,
      notes: route.notes || '',
      createdAt: now,
      updatedAt: now
    };
  });

  const buses = [
    ['BUS-101', 'NYC-4821', 'HUD', 'Mercedes-Benz Sprinter', 14, 'available'],
    ['BUS-102', 'NYC-7719', 'HUD', 'Motor Coach Industries J4500', 52, 'available'],
    ['BUS-204', 'PA-9182', 'LBT', 'Van Hool TX45', 52, 'in_service'],
    ['BUS-310', 'LT23 ABC', 'CRC', 'Volvo 9700', 49, 'available'],
    ['BUS-412', 'LT23 XYZ', 'CRC', 'Mercedes-Benz Tourismo', 30, 'maintenance'],
    ['BUS-205', 'NJ-5542', 'LBT', 'Setra S 515 HD', 44, 'available'],
    ['ESP-01', 'Not publicly verified', 'ESP', 'Luxury touring coach', 65, 'available'],
    ['ESP-02', 'Not publicly verified', 'ESP', 'Luxury touring coach', 63, 'available'],
    ['ESP-03', 'Not publicly verified', 'ESP', 'Luxury touring coach', 61, 'available']
  ].map(([code, registration, companyCode, type, capacity, availability]) => ({
    id: newId('bus'),
    code,
    registration,
    companyId: companies.find((entry) => entry.code === companyCode).id,
    type,
    capacity,
    image: '',
    availability,
    active: true,
    notes: '',
    createdAt: now,
    updatedAt: now
  }));

  const routeByCode = new Map(routes.map((route) => [route.code, route]));
  const journeySeed = [
    { route: 'RT-101', bus: 'BUS-101', offsetMin: -110, dur: 260 },
    { route: 'RT-204', bus: 'BUS-204', offsetMin: 120, dur: 280 },
    { route: 'RT-310', bus: 'BUS-310', offsetMin: -300, dur: 170 },
    { route: 'RT-412', bus: 'BUS-412', offsetMin: -180, dur: 280 }
  ];

  const journeys = [];
  for (const seed of journeySeed) {
    const route = routeByCode.get(seed.route);
    const bus = buses.find((entry) => entry.code === seed.bus);
    const company = companies.find((entry) => entry.id === bus.companyId);
    const moment = Date.now() + seed.offsetMin * MINUTE;
    const departureAt = zonedToIso(zonedDate(moment, route.timezone), zonedTime(moment, route.timezone), route.timezone);
    const arrivalAt = new Date(Date.parse(departureAt) + seed.dur * MINUTE).toISOString();
    const routeStops = route.stopIds.map((id) => stops.find((stop) => stop.id === id));
    const stopTimes = buildStopTimes(route, departureAt, arrivalAt, routeStops);
    journeys.push({
      id: newId('jrn'),
      code: `JRN-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      companyId: company.id,
      busId: bus.id,
      routeId: route.id,
      origin: routeStops[0].name,
      destination: routeStops[routeStops.length - 1].name,
      departureAt,
      arrivalAt,
      scheduledDepartureAt: departureAt,
      scheduledArrivalAt: arrivalAt,
      stopTimes,
      status: 'scheduled',
      delayed: false,
      delayMinutes: 0,
      delayReason: '',
      confirmedArrivalAt: null,
      publicVisible: true,
      notes: '',
      createdAt: now,
      updatedAt: now
    });
  }

  // A delayed service and a cancelled departure show every state an operator
  // can publish.
  const delayedRoute = routes.find((route) => route.code === 'RT-101');
  const delayedMoment = Date.now() - 40 * MINUTE;
  const delayedDep = zonedToIso(zonedDate(delayedMoment, delayedRoute.timezone), zonedTime(delayedMoment, delayedRoute.timezone), delayedRoute.timezone);
  const delayedArr = new Date(Date.parse(delayedDep) + 260 * MINUTE).toISOString();
  const delayedBus = buses.find((entry) => entry.code === 'BUS-102');
  const delayedStops = delayedRoute.stopIds.map((id) => stops.find((stop) => stop.id === id));
  journeys.push({
    id: newId('jrn'),
    code: `JRN-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
    companyId: delayedBus.companyId,
    busId: delayedBus.id,
    routeId: delayedRoute.id,
    origin: delayedStops[0].name,
    destination: delayedStops[delayedStops.length - 1].name,
    departureAt: delayedDep,
    arrivalAt: new Date(Date.parse(delayedArr) + 35 * MINUTE).toISOString(),
    scheduledDepartureAt: delayedDep,
    scheduledArrivalAt: delayedArr,
    stopTimes: buildStopTimes(delayedRoute, delayedDep, new Date(Date.parse(delayedArr) + 35 * MINUTE).toISOString(), delayedStops),
    status: 'delayed',
    delayed: true,
    delayMinutes: 35,
    delayReason: 'Heavy traffic on the Connecticut Turnpike.',
    confirmedArrivalAt: null,
    publicVisible: true,
    notes: 'Revised arrival published at the despatch window.',
    createdAt: now,
    updatedAt: now
  });

  const cancelledRoute = routes.find((route) => route.code === 'RT-204');
  const cancelledBus = buses.find((entry) => entry.code === 'BUS-205');
  const cancelledStops = cancelledRoute.stopIds.map((id) => stops.find((stop) => stop.id === id));
  const cancelledDep = new Date(Date.now() + DAY).toISOString();
  const cancelledArr = new Date(Date.parse(cancelledDep) + 280 * MINUTE).toISOString();
  journeys.push({
    id: newId('jrn'),
    code: `JRN-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
    companyId: cancelledBus.companyId,
    busId: cancelledBus.id,
    routeId: cancelledRoute.id,
    origin: cancelledStops[0].name,
    destination: cancelledStops[cancelledStops.length - 1].name,
    departureAt: cancelledDep,
    arrivalAt: cancelledArr,
    scheduledDepartureAt: cancelledDep,
    scheduledArrivalAt: cancelledArr,
    stopTimes: buildStopTimes(cancelledRoute, cancelledDep, cancelledArr, cancelledStops),
    status: 'cancelled',
    delayed: false,
    delayMinutes: 0,
    delayReason: '',
    cancelReason: 'Vehicle withdrawn for unscheduled maintenance.',
    confirmedArrivalAt: null,
    publicVisible: true,
    notes: '',
    createdAt: now,
    updatedAt: now
  });

  return { companies, buses, routes, stops, journeys };
}

// Distribute stops along the route by where they sit on the polyline, with a
// short dwell at each intermediate stop.
function buildStopTimes(route, departureAt, arrivalAt, orderedStops) {
  const geometry = buildGeometry(route);
  const departureMs = Date.parse(departureAt);
  const arrivalMs = Date.parse(arrivalAt);
  const list = orderedStops.filter(Boolean);
  if (!geometry || !Number.isFinite(departureMs) || !Number.isFinite(arrivalMs) || arrivalMs <= departureMs || !list.length) {
    return [];
  }
  return list.map((stop, index) => {
    const last = index === list.length - 1;
    const fraction = last ? 1 : (fractionForPoint(geometry, [stop.lat, stop.lng]) ?? index / (list.length - 1));
    const arrival = departureMs + (arrivalMs - departureMs) * fraction;
    const departure = last ? arrival : Math.min(arrivalMs, arrival + 3 * MINUTE);
    return {
      stopId: stop.id,
      arrivalAt: new Date(Math.round(arrival)).toISOString(),
      departureAt: new Date(Math.round(departure)).toISOString()
    };
  });
}

/* ------------------------------------------------------------------ */
/* Service                                                             */
/* ------------------------------------------------------------------ */

const LEGACY_NIGERIAN_COMPANY_CODES = new Set(['GIG', 'CHS', 'ABC']);
const NIGERIAN_NETWORK_MARKERS = [
  'lagos', 'abuja', 'ibadan', 'onitsha', 'enugu', 'benin city', 'kaduna',
  'ilorin', 'lokoja', 'suleja', 'sagamu', 'ojota', 'utako', 'asaba',
  'kano', 'port harcourt', 'nigeria'
];

function isLegacyNigerianNetwork(companies, stops, routes) {
  if ((companies || []).some((company) => LEGACY_NIGERIAN_COMPANY_CODES.has(String(company && company.code || '').toUpperCase()))) {
    return true;
  }
  if ((stops || []).some((stop) => {
    const haystack = `${stop && stop.name || ''} ${stop && stop.city || ''} ${stop && stop.address || ''}`.toLowerCase();
    return NIGERIAN_NETWORK_MARKERS.some((marker) => haystack.includes(marker));
  })) {
    return true;
  }
  if ((routes || []).some((route) => {
    const haystack = `${route && route.name || ''} ${route && route.origin || ''} ${route && route.destination || ''}`.toLowerCase();
    return NIGERIAN_NETWORK_MARKERS.some((marker) => haystack.includes(marker));
  })) {
    return true;
  }
  return false;
}

function createBusService({ pool, dataDirectory }) {
  const store = pool ? createPostgresStore(pool) : createJsonStore(path.join(dataDirectory, 'bus.json'));
  const collections = ['companies', 'buses', 'routes', 'stops', 'journeys', 'bookings', 'audit'];
  let ready = false;

  async function init() {
    if (pool) {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS bus_records (
          collection TEXT NOT NULL,
          id TEXT NOT NULL,
          payload JSONB NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (collection, id)
        )
      `);
    } else {
      await fs.mkdir(dataDirectory, { recursive: true });
    }
    const existing = await store.list('companies');
    const existingStops = await store.list('stops');
    const existingRoutes = await store.list('routes');
    if (!existing.length) {
      const seed = seedLibrary();
      for (const collection of collections.slice(0, 5)) {
        for (const record of seed[collection]) await store.put(collection, record);
      }
      await store.put('audit', {
        id: newId('aud'),
        action: 'seed',
        entity: 'network',
        entityId: 'initial',
        summary: 'Sample operators, stops, routes, buses and journeys created.',
        actor: 'system',
        at: new Date().toISOString()
      });
      console.log('[bus] seeded operator network, routes and journeys');
    } else if (isLegacyNigerianNetwork(existing, existingStops, existingRoutes)) {
      const seed = seedLibrary();
      for (const collection of collections.slice(0, 5)) {
        await store.clear(collection);
        for (const record of seed[collection]) await store.put(collection, record);
      }
      await store.put('audit', {
        id: newId('aud'),
        action: 'migrate',
        entity: 'network',
        entityId: 'legacy-nigerian-to-us-uk',
        summary: 'Replaced legacy Nigerian demonstration bus network with US/UK network. Bookings, shipments and other customer records preserved.',
        actor: 'system',
        at: new Date().toISOString()
      });
      console.log('[bus] migrated legacy Nigerian network to US/UK network');
    }
    ready = true;
  }

  async function all() {
    const [companies, buses, routes, stops, journeys, bookings] = await Promise.all([
      store.list('companies'), store.list('buses'), store.list('routes'),
      store.list('stops'), store.list('journeys'), store.list('bookings')
    ]);
    return { companies, buses, routes, stops, journeys, bookings };
  }

  function context(library) {
    const companies = new Map(library.companies.map((entry) => [entry.id, entry]));
    const buses = new Map(library.buses.map((entry) => [entry.id, entry]));
    const routes = new Map(library.routes.map((entry) => [entry.id, entry]));
    const stops = new Map(library.stops.map((entry) => [entry.id, entry]));
    return { companies, buses, routes, stops };
  }

  function stateFor(journey, library, maps, now = Date.now()) {
    const route = maps.routes.get(journey.routeId) || null;
    const routeStops = route ? (route.stopIds || []).map((id) => maps.stops.get(id)).filter(Boolean) : [];
    return computeJourneyState({
      journey,
      company: maps.companies.get(journey.companyId) || null,
      bus: maps.buses.get(journey.busId) || null,
      route,
      stops: routeStops,
      now
    });
  }

  function visibleState(journey, route, bus, company) {
    return journey.publicVisible !== false
      && Boolean(route && bus && company)
      && route.active !== false
      && bus.active !== false
      && company.active !== false;
  }

  async function audit(action, entity, entityId, summary, actor = 'admin') {
    await store.put('audit', {
      id: newId('aud'),
      action,
      entity,
      entityId,
      summary: text(summary, 220),
      actor: text(actor, 80),
      at: new Date().toISOString()
    });
  }

  async function findOne(collection, id) {
    const records = await store.list(collection);
    return records.find((record) => record.id === id) || null;
  }

  async function removeOrFail(collection, id, blockers = []) {
    const record = await findOne(collection, id);
    if (!record) {
      const error = new Error('That record no longer exists.');
      error.status = 404;
      throw error;
    }
    for (const blocker of blockers) {
      if (blocker.count > 0) {
        const error = new Error(blocker.message);
        error.status = 409;
        throw error;
      }
    }
    await store.remove(collection, id);
    return record;
  }

  async function publicSearch(filters = {}) {
    const library = await all();
    const maps = context(library);
    const now = Date.now();
    const query = text(filters.q, 100).toLowerCase();
    const from = text(filters.from, 90).toLowerCase();
    const to = text(filters.to, 90).toLowerCase();
    const operator = text(filters.operator, 90).toLowerCase();
    const date = text(filters.date, 10);
    const results = [];

    for (const journey of library.journeys) {
      const company = maps.companies.get(journey.companyId);
      const bus = maps.buses.get(journey.busId);
      const route = maps.routes.get(journey.routeId);
      if (!route || !visibleState(journey, route, bus, company)) continue;
      if (date && zonedDate(journey.departureAt, timeZoneFor(route, journey)) !== date) continue;
      if (from && !journey.origin.toLowerCase().includes(from)) continue;
      if (to && !journey.destination.toLowerCase().includes(to)) continue;
      if (operator && !`${company.name} ${company.code}`.toLowerCase().includes(operator)) continue;
      const routeStops = (route.stopIds || []).map((id) => maps.stops.get(id)).filter(Boolean);
      if (query) {
        const haystack = [
          bus.code, bus.registration, bus.type,
          company.name, company.code,
          route.code, route.name,
          journey.origin, journey.destination,
          ...routeStops.flatMap((stop) => [stop.name, stop.city, stop.address, stop.code])
        ].join(' ').toLowerCase();
        if (!haystack.includes(query)) continue;
      }
      const state = stateFor(journey, library, maps, now);
      results.push(journeySummary(state));
    }

    const rank = { in_transit: 0, scheduled: 1, completed: 2, cancelled: 3, invalid: 4 };
    results.sort((left, right) => {
      const byStatus = (rank[left.status] ?? 9) - (rank[right.status] ?? 9);
      if (byStatus !== 0) return byStatus;
      return Date.parse(left.departureAt) - Date.parse(right.departureAt);
    });
    return { journeys: results.slice(0, 60), serverTime: new Date(now).toISOString(), timezone: 'local' };
  }

  async function detail(id, { publicOnly = false } = {}) {
    const library = await all();
    const maps = context(library);
    const journey = library.journeys.find((entry) => entry.id === id || entry.code === id);
    if (!journey) {
      const error = new Error('That journey could not be found.');
      error.status = 404;
      throw error;
    }
    const company = maps.companies.get(journey.companyId);
    const bus = maps.buses.get(journey.busId);
    const route = maps.routes.get(journey.routeId);
    if (publicOnly && (!route || !visibleState(journey, route, bus, company))) {
      const error = new Error('That journey is not published for public tracking.');
      error.status = 404;
      throw error;
    }
    const state = stateFor(journey, library, maps);
    return {
      journey: {
        ...state,
        publicVisible: journey.publicVisible !== false,
        notes: journey.notes || '',
        cancelReason: journey.cancelReason || '',
        createdAt: journey.createdAt
      },
      serverTime: state.serverTime,
      timezone: state.timezone,
      source: 'Published journey schedule and configured route geometry'
    };
  }

  async function positionOnly(id) {
    const snapshot = await detail(id, { publicOnly: true });
    const journey = snapshot.journey;
    return {
      id: journey.id,
      status: journey.status,
      statusLabel: journey.statusLabel,
      delayed: journey.delayed,
      delayMinutes: journey.delayMinutes,
      confirmed: journey.confirmed,
      progress: journey.progress,
      progressPct: journey.progressPct,
      position: journey.position,
      nextStop: journey.nextStop,
      remainingMinutes: journey.remainingMinutes,
      departureAt: journey.departureAt,
      arrivalAt: journey.arrivalAt,
      serverTime: snapshot.serverTime
    };
  }

  async function publicNetwork() {
    const library = await all();
    const maps = context(library);
    const routes = library.routes
      .filter((route) => route.active !== false)
      .map((route) => {
        const stops = (route.stopIds || []).map((id) => maps.stops.get(id)).filter(Boolean);
        const operator = maps.companies.get(route.companyId);
        const buses = library.journeys
          .filter((journey) => journey.routeId === route.id && journey.publicVisible !== false)
          .map((journey) => maps.buses.get(journey.busId))
          .filter(Boolean);
        return {
          id: route.id,
          code: route.code,
          name: route.name,
          operator: operator?.name || '—',
          origin: stops[0]?.name || '—',
          destination: stops[stops.length - 1]?.name || '—',
          distanceKm: route.distanceKm,
          durationMin: route.durationMin,
          stopCount: stops.length,
          busCount: new Set(buses.map((bus) => bus.id)).size,
          operatingDays: route.operatingDays,
          timezone: timeZoneFor(route),
          path: route.path,
          stops: stops.map((stop) => ({ code: stop.code, name: stop.name, lat: stop.lat, lng: stop.lng }))
        };
      });
    return { routes, serverTime: new Date().toISOString(), timezone: 'local' };
  }

  async function adminOverview() {
    const library = await all();
    const maps = context(library);
    const now = Date.now();
    const states = library.journeys.map((journey) => stateFor(journey, library, maps, now));
    const activeJourneyBusIds = new Set(states.filter((state) => state.status === 'in_transit').map((state) => state.busId));
    const upcomingJourneyBusIds = new Set(states.filter((state) => state.status === 'scheduled').map((state) => state.busId));
    const stats = {
      totalBuses: library.buses.length,
      activeBuses: library.buses.filter((bus) => bus.active !== false).length,
      availableBuses: library.buses.filter((bus) => bus.active !== false && bus.availability === 'available').length,
      scheduledBuses: new Set([...activeJourneyBusIds, ...upcomingJourneyBusIds]).size,
      totalCompanies: library.companies.length,
      activeCompanies: library.companies.filter((company) => company.active !== false).length,
      totalRoutes: library.routes.length,
      totalStops: library.stops.length,
      totalJourneys: library.journeys.length,
      activeJourneys: states.filter((state) => state.status === 'in_transit').length,
      delayedJourneys: states.filter((state) => state.delayed && state.status !== 'completed').length,
      completedJourneys: states.filter((state) => state.status === 'completed').length,
      upcomingJourneys: states.filter((state) => state.status === 'scheduled').length,
      cancelledJourneys: states.filter((state) => state.status === 'cancelled').length
    };
    const audit = (await store.list('audit'))
      .sort((left, right) => Date.parse(right.at) - Date.parse(left.at))
      .slice(0, 12);
    return {
      stats,
      companies: library.companies,
      buses: library.buses,
      routes: library.routes,
      stops: library.stops,
      journeys: library.journeys.map((journey, index) => {
        const state = states[index];
        return {
          ...journey,
          state: {
            status: state.status,
            statusLabel: state.statusLabel,
            progressPct: state.progressPct,
            position: state.position,
            nextStop: state.nextStop,
            remainingMinutes: state.remainingMinutes,
            stage: state.stage,
            confirmed: state.confirmed,
            distanceTravelledKm: state.distanceTravelledKm,
            distanceTotalKm: state.distanceTotalKm
          }
        };
      }),
      audit,
      serverTime: new Date(now).toISOString(),
      timezone: 'UTC',
      storage: pool ? 'postgres' : 'file'
    };
  }

  /* --------------------------- companies --------------------------- */

  async function saveCompany(input, id) {
    const existing = id ? await findOne('companies', id) : null;
    if (id && !existing) {
      const error = new Error('That transport company no longer exists.');
      error.status = 404;
      throw error;
    }
    const name = text(input.name, 90);
    if (name.length < 2) {
      const error = new Error('Enter the transport company name.');
      error.status = 400;
      throw error;
    }
    const logo = String(input.logo || existing?.logo || '');
    if (logo && (logo.length > MAX_IMAGE_CHARS || !IMAGE_DATA_URL.test(logo))) {
      const error = new Error('Company logos must be a PNG, JPEG or WebP image under 700 KB.');
      error.status = 400;
      throw error;
    }
    const now = new Date().toISOString();
    const record = {
      id: existing?.id || newId('cmp'),
      code: upper(input.code, 12) || existing?.code || `OP-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
      name,
      abbreviation: text(input.abbreviation, 20) || existing?.abbreviation || '',
      phone: text(input.phone, 32),
      email: text(input.email, 120).toLowerCase(),
      address: text(input.address, 160),
      website: text(input.website, 120),
      logo,
      active: flag(input.active, existing?.active !== false),
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };
    if (record.phone) {
      const phone = normalizePhone(record.phone);
      if (!phone.valid) {
        const error = new Error('Enter a valid US (+1), UK (+44) or Ukraine (+380) phone number.');
        error.status = 400;
        throw error;
      }
      record.phone = phone.formatted;
    }
    if (record.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(record.email)) {
      const error = new Error('Enter a valid company email address.');
      error.status = 400;
      throw error;
    }
    await store.put('companies', record);
    await audit(existing ? 'company.update' : 'company.create', 'company', record.id, `${existing ? 'Updated' : 'Registered'} ${record.name}`);
    return record;
  }

  async function deleteCompany(id) {
    const buses = (await store.list('buses')).filter((bus) => bus.companyId === id).length;
    const routes = (await store.list('routes')).filter((route) => route.companyId === id).length;
    const journeys = (await store.list('journeys')).filter((journey) => journey.companyId === id).length;
    return removeOrFail('companies', id, [
      { count: buses, message: `This company still has ${buses} registered bus(es). Reassign or deactivate them first.` },
      { count: routes, message: `This company still owns ${routes} route(s). Reassign or deactivate them first.` },
      { count: journeys, message: `This company still has ${journeys} journey(s). Remove or reassign them first.` }
    ].map((entry) => entry));
  }

  /* ----------------------------- buses ----------------------------- */

  async function saveBus(input, id) {
    const existing = id ? await findOne('buses', id) : null;
    if (id && !existing) {
      const error = new Error('That bus no longer exists.');
      error.status = 404;
      throw error;
    }
    const company = await findOne('companies', text(input.companyId, 40));
    if (!company) {
      const error = new Error('Choose the transport company that operates this bus.');
      error.status = 400;
      throw error;
    }
    const registration = upper(input.registration, 16);
    if (registration.length < 4) {
      const error = new Error('Enter the vehicle registration number.');
      error.status = 400;
      throw error;
    }
    const code = upper(input.code, 20) || existing?.code || `BUS-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const duplicateCode = (await store.list('buses')).find((bus) => bus.code === code && bus.id !== existing?.id);
    if (duplicateCode) {
      const error = new Error('That bus identification number is already in use.');
      error.status = 409;
      throw error;
    }
    const duplicatePlate = (await store.list('buses')).find((bus) => bus.registration === registration && bus.id !== existing?.id);
    if (duplicatePlate) {
      const error = new Error('That vehicle registration number is already registered.');
      error.status = 409;
      throw error;
    }
    const image = String(input.image || existing?.image || '');
    if (image && (image.length > MAX_IMAGE_CHARS || !IMAGE_DATA_URL.test(image))) {
      const error = new Error('Bus images must be a PNG, JPEG or WebP under 700 KB.');
      error.status = 400;
      throw error;
    }
    const availability = ['available', 'in_service', 'maintenance'].includes(text(input.availability, 20))
      ? text(input.availability, 20)
      : 'available';
    const now = new Date().toISOString();
    const record = {
      id: existing?.id || newId('bus'),
      code,
      registration,
      companyId: company.id,
      type: text(input.type, 60) || 'Coach',
      capacity: integer(input.capacity, 44, 1, 200),
      image,
      availability,
      active: flag(input.active, existing?.active !== false),
      notes: text(input.notes, 160),
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };
    await store.put('buses', record);
    await audit(existing ? 'bus.update' : 'bus.create', 'bus', record.id, `${existing ? 'Updated' : 'Registered'} ${record.code} · ${record.registration}`);
    return record;
  }

  async function deleteBus(id) {
    const journeys = (await store.list('journeys'))
      .filter((journey) => journey.busId === id && !['completed', 'cancelled'].includes(journey.status)).length;
    return removeOrFail('buses', id, [
      { count: journeys, message: 'This bus is assigned to active or upcoming journeys. Reassign or cancel those journeys first.' }
    ]);
  }

  /* ----------------------------- stops ----------------------------- */

  async function saveStop(input, id) {
    const existing = id ? await findOne('stops', id) : null;
    if (id && !existing) {
      const error = new Error('That bus stop no longer exists.');
      error.status = 404;
      throw error;
    }
    const name = text(input.name, 90);
    if (name.length < 2) {
      const error = new Error('Enter the bus stop name.');
      error.status = 400;
      throw error;
    }
    if (input.lat === '' || input.lng === '' || input.lat === undefined || input.lng === null) {
      const error = new Error('Choose the stop coordinates on the map or type them in.');
      error.status = 400;
      throw error;
    }
    const pointError = validatePoint(input.lat, input.lng);
    if (pointError) {
      const error = new Error(pointError);
      error.status = 400;
      throw error;
    }
    const now = new Date().toISOString();
    const record = {
      id: existing?.id || newId('stp'),
      name,
      code: upper(input.code, 12) || existing?.code || `STP-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
      address: text(input.address, 160),
      city: text(input.city, 60),
      lat: decimal(input.lat, 0),
      lng: decimal(input.lng, 0),
      active: flag(input.active, existing?.active !== false),
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };
    await store.put('stops', record);
    await audit(existing ? 'stop.update' : 'stop.create', 'stop', record.id, `${existing ? 'Updated' : 'Added'} ${record.name}`);
    return record;
  }

  async function deleteStop(id) {
    const routes = (await store.list('routes')).filter((route) => (route.stopIds || []).includes(id)).length;
    return removeOrFail('stops', id, [
      { count: routes, message: `This stop is used by ${routes} route(s). Remove it from those routes first.` }
    ]);
  }

  /* ---------------------------- routes ----------------------------- */

  async function saveRoute(input, id) {
    const existing = id ? await findOne('routes', id) : null;
    if (id && !existing) {
      const error = new Error('That route no longer exists.');
      error.status = 404;
      throw error;
    }
    const company = await findOne('companies', text(input.companyId, 40));
    if (!company) {
      const error = new Error('Assign the route to a transport company.');
      error.status = 400;
      throw error;
    }
    const stops = await store.list('stops');
    const stopMap = new Map(stops.map((stop) => [stop.id, stop]));
    const stopIds = (Array.isArray(input.stopIds) ? input.stopIds : [])
      .map((value) => String(value))
      .filter((value, index, list) => stopMap.has(value) && list.indexOf(value) === index);
    if (stopIds.length < 2) {
      const error = new Error('A route needs at least a departure terminal and a destination terminal.');
      error.status = 400;
      throw error;
    }
    const path = cleanPath(input.path);
    if (path.length < 2) {
      const error = new Error('Draw the route on the map (or paste coordinates) — at least two points are required.');
      error.status = 400;
      throw error;
    }
    const name = text(input.name, 90);
    if (name.length < 2) {
      const error = new Error('Enter the route name.');
      error.status = 400;
      throw error;
    }
    const durationMin = integer(input.durationMin, 0, 10, 2880);
    if (durationMin < 10) {
      const error = new Error('The estimated journey duration must be at least 10 minutes.');
      error.status = 400;
      throw error;
    }
    const now = new Date().toISOString();
    const record = {
      id: existing?.id || newId('rte'),
      code: upper(input.code, 16) || existing?.code || `RT-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
      name,
      companyId: company.id,
      stopIds,
      path,
      distanceKm: integer(input.distanceKm, Math.round(buildGeometry({ path })?.totalKm || 0), 1, 5000),
      durationMin,
      operatingDays: cleanOperatingDays(input.operatingDays).length
        ? cleanOperatingDays(input.operatingDays)
        : (existing?.operatingDays || OPERATING_DAYS),
      operatingStart: normaliseClock(input.operatingStart, existing?.operatingStart || '06:00'),
      operatingEnd: normaliseClock(input.operatingEnd, existing?.operatingEnd || '22:00'),
      timezone: isTimeZone(input.timezone) ? input.timezone : (existing?.timezone || DEFAULT_TIMEZONE),
      active: flag(input.active, existing?.active !== false),
      notes: text(input.notes, 200),
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };
    await store.put('routes', record);
    await audit(existing ? 'route.update' : 'route.create', 'route', record.id, `${existing ? 'Updated' : 'Created'} ${record.code} · ${record.name}`);
    return record;
  }

  async function deleteRoute(id) {
    const journeys = (await store.list('journeys')).filter((journey) => journey.routeId === id).length;
    return removeOrFail('routes', id, [
      { count: journeys, message: `This route has ${journeys} journey(s) on record. Remove those journeys first.` }
    ]);
  }

  /* --------------------------- journeys ---------------------------- */

  function journeySchedule(input, route, stops, existing) {
    const timezone = timeZoneFor(route);
    const departureAt = zonedToIso(input.departureDate, input.departureTime, timezone);
    const arrivalAt = zonedToIso(input.arrivalDate, input.arrivalTime, timezone);
    if (!departureAt) {
      const error = new Error(`Enter the departure date and time in ${timezone}.`);
      error.status = 400;
      throw error;
    }
    if (!arrivalAt) {
      const error = new Error(`Enter the expected arrival date and time in ${timezone}.`);
      error.status = 400;
      throw error;
    }
    if (Date.parse(arrivalAt) <= Date.parse(departureAt)) {
      const error = new Error('The expected arrival must be after the departure. For an overnight journey, use the next date.');
      error.status = 400;
      throw error;
    }
    let stopTimes = buildStopTimes(route, departureAt, arrivalAt, stops);
    if (Array.isArray(input.stopSchedule) && input.stopSchedule.length) {
      const manual = [];
      for (const entry of input.stopSchedule) {
        if (!stops.some((stop) => stop.id === entry.stopId)) continue;
        const stopDeparture = zonedToIso(entry.departureDate || input.departureDate, entry.departureTime, timezone);
        const stopArrival = zonedToIso(entry.arrivalDate || input.departureDate, entry.arrivalTime || entry.departureTime, timezone);
        if (!stopArrival || !stopDeparture) continue;
        manual.push({ stopId: entry.stopId, arrivalAt: stopArrival, departureAt: stopDeparture });
      }
      if (manual.length === stops.length) stopTimes = manual;
    }
    let previous = Date.parse(departureAt);
    for (const entry of stopTimes) {
      const arrival = Date.parse(entry.arrivalAt);
      if (!Number.isFinite(arrival) || arrival < previous) {
        const error = new Error('Stop times must be in order and may not run before the departure.');
        error.status = 400;
        throw error;
      }
      previous = Math.max(arrival, Date.parse(entry.departureAt) || arrival);
    }
    return { departureAt, arrivalAt, stopTimes };
  }

  async function saveJourney(input, id) {
    const existing = id ? await findOne('journeys', id) : null;
    if (id && !existing) {
      const error = new Error('That journey no longer exists.');
      error.status = 404;
      throw error;
    }
    const merged = { ...(existing || {}), ...input };
    const company = await findOne('companies', text(merged.companyId, 40));
    const bus = await findOne('buses', text(merged.busId, 40));
    const route = await findOne('routes', text(merged.routeId, 40));
    if (!company) {
      const error = new Error('Assign the journey to a transport company.');
      error.status = 400;
      throw error;
    }
    if (!bus) {
      const error = new Error('Assign a registered bus to the journey.');
      error.status = 400;
      throw error;
    }
    if (bus.companyId !== company.id) {
      const error = new Error('The selected bus is registered to a different transport company.');
      error.status = 400;
      throw error;
    }
    if (!route) {
      const error = new Error('Select the route this journey follows.');
      error.status = 400;
      throw error;
    }
    const stopRecords = await store.list('stops');
    const orderedStops = (route.stopIds || []).map((stopId) => stopRecords.find((stop) => stop.id === stopId)).filter(Boolean);
    if (!orderedStops.length) {
      const error = new Error('The selected route has no configured stops.');
      error.status = 409;
      throw error;
    }
    const schedule = journeySchedule(merged, route, orderedStops, existing);
    const status = ['scheduled', 'delayed', 'cancelled', 'completed'].includes(text(merged.status, 20))
      ? text(merged.status, 20)
      : 'scheduled';
    const now = new Date().toISOString();
    const delayMinutes = status === 'delayed' ? Math.max(0, integer(merged.delayMinutes, 0, 0, 1440)) : 0;
    const record = {
      id: existing?.id || newId('jrn'),
      code: existing?.code || `JRN-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      companyId: company.id,
      busId: bus.id,
      routeId: route.id,
      origin: text(merged.origin, 90) || orderedStops[0].name,
      destination: text(merged.destination, 90) || orderedStops[orderedStops.length - 1].name,
      departureAt: schedule.departureAt,
      arrivalAt: schedule.arrivalAt,
      scheduledDepartureAt: existing?.scheduledDepartureAt || schedule.departureAt,
      scheduledArrivalAt: schedule.arrivalAt,
      stopTimes: schedule.stopTimes,
      status,
      delayed: status === 'delayed' || delayMinutes > 0,
      delayMinutes,
      delayReason: status === 'delayed' ? text(merged.delayReason || existing?.delayReason, 160) : '',
      cancelReason: status === 'cancelled' ? text(merged.cancelReason || existing?.cancelReason, 160) : '',
      confirmedArrivalAt: status === 'completed'
        ? (existing?.confirmedArrivalAt || isoOrNull(merged.confirmedArrivalAt) || now)
        : null,
      publicVisible: flag(merged.publicVisible, existing ? existing.publicVisible !== false : true),
      notes: text(merged.notes, 200),
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };
    await store.put('journeys', record);
    await audit(existing ? 'journey.update' : 'journey.create', 'journey', record.id, `${existing ? 'Updated' : 'Created'} ${record.code} · ${record.origin} → ${record.destination}`);
    return record;
  }

  async function deleteJourney(id) {
    return removeOrFail('journeys', id, []);
  }

  async function applyDelay(id, input) {
    const journey = await findOne('journeys', id);
    if (!journey) {
      const error = new Error('That journey no longer exists.');
      error.status = 404;
      throw error;
    }
    if (journey.confirmedArrivalAt) {
      const error = new Error('This arrival is already confirmed; a delay can no longer be applied.');
      error.status = 409;
      throw error;
    }
    const delayMinutes = integer(input.delayMinutes, 0, 1, 1440);
    const reason = text(input.reason, 160);
    if (reason.length < 3) {
      const error = new Error('Enter the reason for the delay.');
      error.status = 400;
      throw error;
    }
    const route = await findOne('routes', journey.routeId);
    if (!route) {
      const error = new Error('The journey route is missing.');
      error.status = 409;
      throw error;
    }
    const stops = (await store.list('stops'));
    const orderedStops = (route.stopIds || []).map((stopId) => stops.find((stop) => stop.id === stopId)).filter(Boolean);
    let departureAt = journey.departureAt;
    // A journey that has not left yet simply shifts its departure; a journey
    // already on the road keeps the departure and stretches the remaining time.
    if (Date.now() < Date.parse(journey.departureAt)) {
      departureAt = new Date(Date.parse(journey.departureAt) + delayMinutes * MINUTE).toISOString();
    }
    const baseArrival = Date.parse(journey.arrivalAt);
    const arrivalAt = new Date(baseArrival + delayMinutes * MINUTE).toISOString();
    const stopTimes = buildStopTimes(route, departureAt, arrivalAt, orderedStops);
    const updated = {
      ...journey,
      departureAt,
      scheduledDepartureAt: journey.scheduledDepartureAt || journey.departureAt,
      arrivalAt,
      scheduledArrivalAt: journey.scheduledArrivalAt || journey.arrivalAt,
      stopTimes,
      status: 'delayed',
      delayed: true,
      delayMinutes: (Number(journey.delayMinutes) || 0) + delayMinutes,
      delayReason: reason,
      updatedAt: new Date().toISOString()
    };
    await store.put('journeys', updated);
    await audit('journey.delay', 'journey', journey.id, `${journey.code} delayed ${delayMinutes} min · ${reason}`);
    return updated;
  }

  async function setJourneyStatus(id, input) {
    const journey = await findOne('journeys', id);
    if (!journey) {
      const error = new Error('That journey no longer exists.');
      error.status = 404;
      throw error;
    }
    const status = text(input.status, 20);
    if (!['scheduled', 'cancelled', 'completed', 'delayed'].includes(status)) {
      const error = new Error('Choose scheduled, delayed, cancelled or completed.');
      error.status = 400;
      throw error;
    }
    if (status === 'cancelled' && text(input.reason, 160).length < 3) {
      const error = new Error('Enter the reason for cancelling this journey.');
      error.status = 400;
      throw error;
    }
    if (status === 'completed' && Date.now() < Date.parse(journey.departureAt)) {
      const error = new Error('A journey cannot be completed before its departure.');
      error.status = 400;
      throw error;
    }
    const updated = {
      ...journey,
      status,
      cancelledAt: status === 'cancelled' ? new Date().toISOString() : null,
      cancelReason: status === 'cancelled' ? text(input.reason, 160) : '',
      confirmedArrivalAt: status === 'completed' ? new Date().toISOString() : null,
      confirmedBy: status === 'completed' ? 'administrator' : '',
      updatedAt: new Date().toISOString()
    };
    if (status === 'cancelled') {
      updated.delayed = false;
      updated.delayMinutes = 0;
      updated.delayReason = '';
    }
    await store.put('journeys', updated);
    await audit(`journey.${status}`, 'journey', journey.id, `${journey.code} marked ${status}${input.reason ? ` · ${text(input.reason, 160)}` : ''}`);
    return updated;
  }

  async function toggleJourneyVisibility(id, visible) {
    const journey = await findOne('journeys', id);
    if (!journey) {
      const error = new Error('That journey no longer exists.');
      error.status = 404;
      throw error;
    }
    const updated = { ...journey, publicVisible: Boolean(visible), updatedAt: new Date().toISOString() };
    await store.put('journeys', updated);
    await audit('journey.visibility', 'journey', journey.id, `${journey.code} ${visible ? 'published to' : 'hidden from'} the public tracker`);
    return updated;
  }
  /* ----------------------- passenger bookings ----------------------- */

  const PAYMENT_STATUSES = ['pending', 'paid', 'partial', 'failed', 'refunded'];

  async function findBookingRecord(referenceOrId) {
    const bookings = await store.list('bookings');
    const needle = String(referenceOrId || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    return bookings.find((booking) => {
      if (booking.id === referenceOrId) return true;
      const ref = String(booking.reference || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const token = String(booking.qrToken || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      return (needle && (ref === needle || token === needle));
    }) || null;
  }

  function roundMoney(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
  }

  async function uniqueBookingReference() {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const code = `BK-${Array.from({length:6},()=>'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[crypto.randomInt(32)]).join('')}`;
      const bookings = await store.list('bookings');
      if (!bookings.some((booking) => String(booking.reference || '').toUpperCase() === code)) return code;
    }
    throw new Error('Could not allocate a unique booking reference.');
  }

  async function journeyForBooking(journeyId) {
    const journey = await findOne('journeys', text(journeyId, 40));
    if (!journey) {
      const error = new Error('That journey could not be found.');
      error.status = 404;
      throw error;
    }
    return journey;
  }

  async function createBooking(input, actor = 'admin') {
    const journey = await journeyForBooking(input?.journeyId);
    const passengerName = text(input?.passengerName, 80);
    if (passengerName.length < 2) {
      const error = new Error('Enter the passenger name.');
      error.status = 400;
      throw error;
    }
    const seat = upper(input?.seat, 6);
    if (seat) {
      const bookings = await store.list('bookings');
      const duplicate = bookings.some((booking) =>
        booking.journeyId === journey.id
        && booking.cancelled !== true
        && upper(booking.seat, 6) === seat
      );
      if (duplicate) {
        const error = new Error(`Seat ${seat} is already booked on this journey.`);
        error.status = 409;
        throw error;
      }
    }
    const ticketPrice = roundMoney(input?.ticketPrice);
    if (ticketPrice < 0) {
      const error = new Error('Ticket price cannot be negative.');
      error.status = 400;
      throw error;
    }
    const now = new Date().toISOString();
    const reference = await uniqueBookingReference();
    const qrToken = crypto.randomBytes(24).toString('hex');
    const record = {
      id: newId('bkg'),
      reference,
      qrToken,
      journeyId: journey.id,
      journeyCode: journey.code,
      passengerName,
      passengerPhone: text(input?.passengerPhone, 32),
      passengerEmail: text(input?.passengerEmail, 120).toLowerCase(),
      seat: seat || '',
      ticketPrice,
      currency: upper(input?.currency, 3) || 'USD',
      amountPaid: 0,
      refundedAmount: 0,
      paymentMethod: text(input?.paymentMethod, 40) || 'cash',
      transactionRef: text(input?.transactionRef, 80),
      paymentStatus: 'pending',
      paymentHistory: [{
        at: now,
        actor: text(actor, 80) || 'admin',
        action: 'booking.created',
        ticketPrice,
        amountPaid: 0,
        paymentStatus: 'pending',
        note: text(input?.note, 200)
      }],
      boardingStatus: 'not_boarded',
      boardingAudit: [],
      boardedAt: null,
      boardedBy: null,
      cancelled: false,
      cancelReason: '',
      notes: text(input?.notes, 200),
      createdAt: now,
      updatedAt: now,
      createdBy: text(actor, 80) || 'admin'
    };
    if (record.passengerPhone) {
      const phone = normalizePhone(record.passengerPhone);
      if (!phone.valid) {
        const error = new Error('Enter a valid US (+1), UK (+44) or Ukraine (+380) phone number.');
        error.status = 400;
        throw error;
      }
      record.passengerPhone = phone.formatted;
    }
    await store.put('bookings', record);
    await audit('booking.create', 'booking', record.id, `Created booking ${record.reference} for ${journey.code} · ${passengerName}`);
    return record;
  }

  async function updateBookingPayment(id, input, actor = 'admin') {
    const booking = await findBookingRecord(id);
    if (!booking) {
      const error = new Error('That booking could not be found.');
      error.status = 404;
      throw error;
    }
    if (booking.cancelled) {
      const error = new Error('Cancelled bookings cannot be paid.');
      error.status = 409;
      throw error;
    }
    const now = new Date().toISOString();
    const ticketPrice = input?.ticketPrice !== undefined
      ? roundMoney(input.ticketPrice)
      : booking.ticketPrice;
    if (ticketPrice < 0) {
      const error = new Error('Ticket price cannot be negative.');
      error.status = 400;
      throw error;
    }
    const amountPaid = input?.amountPaid !== undefined
      ? roundMoney(input.amountPaid)
      : booking.amountPaid;
    if (amountPaid < 0) {
      const error = new Error('Amount paid cannot be negative.');
      error.status = 400;
      throw error;
    }
    const paymentMethod = input?.paymentMethod !== undefined
      ? text(input.paymentMethod, 40)
      : booking.paymentMethod;
    const transactionRef = input?.transactionRef !== undefined
      ? text(input.transactionRef, 80)
      : booking.transactionRef;
    const paymentStatus = input?.paymentStatus !== undefined
      ? text(input.paymentStatus, 20).toLowerCase()
      : booking.paymentStatus;
    if (!PAYMENT_STATUSES.includes(paymentStatus)) {
      const error = new Error('Choose a valid payment status: pending, paid, partial, failed or refunded.');
      error.status = 400;
      throw error;
    }
    const refundedAmount = input?.refundedAmount !== undefined
      ? roundMoney(input.refundedAmount)
      : booking.refundedAmount;
    const note = text(input?.note, 200);
    const updated = {
      ...booking,
      ticketPrice,
      amountPaid,
      paymentMethod: paymentMethod || booking.paymentMethod,
      transactionRef,
      paymentStatus,
      refundedAmount,
      updatedAt: now,
      updatedBy: text(actor, 80) || 'admin'
    };
    updated.paymentHistory = [...(booking.paymentHistory || []), {
      at: now,
      actor: text(actor, 80) || 'admin',
      action: 'payment.update',
      ticketPrice,
      amountPaid,
      paymentMethod: updated.paymentMethod,
      transactionRef,
      paymentStatus,
      refundedAmount,
      note
    }];
    if (paymentStatus === 'refunded' || paymentStatus === 'failed') {
      updated.boardingStatus = 'not_boarded';
      updated.boardedAt = null;
      updated.boardedBy = null;
    }
    await store.put('bookings', updated);
    await audit('booking.payment', 'booking', updated.id, `Payment ${paymentStatus} · ${updated.reference} · paid ${amountPaid} of ${ticketPrice}`);
    return updated;
  }

  async function markBookingBoarded(id, actor = 'admin') {
    const booking = await findBookingRecord(id);
    if (!booking) {
      const error = new Error('That booking could not be found.');
      error.status = 404;
      throw error;
    }
    if (booking.cancelled) {
      const error = new Error('Cancelled tickets cannot be boarded.');
      error.status = 409;
      throw error;
    }
    if (booking.paymentStatus !== 'paid') {
      const error = new Error('A valid boarding pass is issued only after payment is confirmed as paid.');
      error.status = 409;
      throw error;
    }
    if (booking.boardingStatus === 'boarded') {
      const error = new Error('This passenger has already been boarded.');
      error.status = 409;
      throw error;
    }
    const now = new Date().toISOString();
    const updated = {
      ...booking,
      boardingStatus: 'boarded',
      boardedAt: now,
      boardedBy: text(actor, 80) || 'admin',
      updatedAt: now,
      boardingAudit: [...(booking.boardingAudit || []), {
        at: now,
        actor: text(actor, 80) || 'admin',
        action: 'boarding.confirmed',
        reason: ''
      }]
    };
    await store.put('bookings', updated);
    await audit('booking.board', 'booking', updated.id, `Boarded ${updated.reference} · ${updated.passengerName}`);
    return updated;
  }

  async function correctBookingBoarding(id, input, actor = 'admin') {
    const booking = await findBookingRecord(id);
    if (!booking) {
      const error = new Error('That booking could not be found.');
      error.status = 404;
      throw error;
    }
    if (booking.boardingStatus !== 'boarded') {
      const error = new Error('Only a boarded passenger can have their boarding corrected.');
      error.status = 409;
      throw error;
    }
    const reason = text(input?.reason, 200);
    if (reason.length < 3) {
      const error = new Error('Enter the reason for correcting this boarding record.');
      error.status = 400;
      throw error;
    }
    const now = new Date().toISOString();
    const updated = {
      ...booking,
      boardingStatus: 'not_boarded',
      boardedAt: null,
      boardedBy: null,
      updatedAt: now,
      boardingAudit: [...(booking.boardingAudit || []), {
        at: now,
        actor: text(actor, 80) || 'admin',
        action: 'boarding.corrected',
        reason
      }]
    };
    await store.put('bookings', updated);
    await audit('booking.board.correct', 'booking', updated.id, `Corrected boarding for ${updated.reference} · ${reason}`);
    return updated;
  }

  async function cancelBooking(id, reason, actor = 'admin') {
    const booking = await findBookingRecord(id);
    if (!booking) {
      const error = new Error('That booking could not be found.');
      error.status = 404;
      throw error;
    }
    const now = new Date().toISOString();
    const updated = {
      ...booking,
      cancelled: true,
      cancelReason: text(reason, 200),
      boardingStatus: 'not_boarded',
      boardedAt: null,
      boardedBy: null,
      paymentStatus: booking.paymentStatus === 'paid' ? 'refunded' : booking.paymentStatus,
      refundedAmount: booking.paymentStatus === 'paid' ? booking.amountPaid : booking.refundedAmount,
      updatedAt: now,
      updatedBy: text(actor, 80) || 'admin',
      paymentHistory: [...(booking.paymentHistory || []), {
        at: now,
        actor: text(actor, 80) || 'admin',
        action: 'booking.cancelled',
        note: text(reason, 200)
      }]
    };
    await store.put('bookings', updated);
    await audit('booking.cancel', 'booking', updated.id, `Cancelled ${updated.reference} · ${text(reason, 120)}`);
    return updated;
  }

  async function listBookings(filters = {}) {
    const bookings = await store.list('bookings');
    const journeyId = text(filters.journeyId, 40);
    const status = text(filters.status, 20).toLowerCase();
    const query = text(filters.q, 100).toLowerCase();
    const journeyMap = new Map((await store.list('journeys')).map((journey) => [journey.id, journey]));
    const routeMap = new Map((await store.list('routes')).map((route) => [route.id, route]));
    const result = bookings.filter((booking) => {
      if (journeyId && booking.journeyId !== journeyId) return false;
      if (status && booking.paymentStatus !== status && booking.boardingStatus !== status) return false;
      if (query) {
        const haystack = `${booking.reference} ${booking.passengerName} ${booking.seat} ${booking.journeyCode}`.toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    }).map((booking) => {
      const journey = journeyMap.get(booking.journeyId) || null;
      return {
        ...booking,
        journey: journey ? { id: journey.id, code: journey.code, origin: journey.origin, destination: journey.destination, departureAt: journey.departureAt, arrivalAt: journey.arrivalAt, timezone: routeMap.get(journey.routeId)?.timezone || 'Europe/London' } : null
      };
    });
    result.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
    return result;
  }

  async function getBooking(idOrReference) {
    const booking = await findBookingRecord(idOrReference);
    if (!booking) {
      const error = new Error('That booking could not be found.');
      error.status = 404;
      throw error;
    }
    const journey = await findOne('journeys', booking.journeyId);
    const company = journey ? await findOne('companies', journey.companyId) : null;
    const bus = journey ? await findOne('buses', journey.busId) : null;
    const route = journey ? await findOne('routes', journey.routeId) : null;
    const stops = route ? await store.list('stops') : [];
    const firstStop = route ? stops.find((stop) => stop.id === (route.stopIds || [])[0]) : null;
    return {
      ...booking,
      journey: journey ? {
        id: journey.id,
        code: journey.code,
        origin: journey.origin,
        destination: journey.destination,
        departureAt: journey.departureAt,
        arrivalAt: journey.arrivalAt,
        timezone: timeZoneFor(route, journey)
      } : null,
      company: company ? { id: company.id, name: company.name, code: company.code, logo: company.logo || '' } : null,
      bus: bus ? { id: bus.id, code: bus.code, registration: bus.registration, type: bus.type, capacity: bus.capacity } : null,
      boardingTerminal: firstStop?.name || journey?.origin || ''
    };
  }

  async function getBookingPass(reference, token) {
    const booking = await findBookingRecord(reference);
    if (!booking || !token || booking.qrToken !== token) {
      const error = new Error('That boarding pass could not be verified.');
      error.status = 404;
      throw error;
    }
    if (booking.cancelled) {
      const error = new Error('This ticket has been cancelled.');
      error.status = 410;
      throw error;
    }
    if (booking.paymentStatus !== 'paid') {
      const error = new Error('A boarding pass is issued only after payment is confirmed.');
      error.status = 403;
      throw error;
    }
    return getBooking(booking.id);
  }

  async function verifyBooking(reference, token) {
    const booking = await findBookingRecord(reference);
    if (!booking || !token || booking.qrToken !== token) {
      return { valid: false, reason: 'invalid' };
    }
    if (booking.cancelled || booking.paymentStatus === 'refunded' || booking.paymentStatus === 'failed') {
      return { valid: false, reason: 'cancelled' };
    }
    if (booking.paymentStatus !== 'paid') {
      return { valid: false, reason: 'unpaid' };
    }
    const journey = await findOne('journeys', booking.journeyId);
    const company = journey ? await findOne('companies', journey.companyId) : null;
    const bus = journey ? await findOne('buses', journey.busId) : null;
    const route = journey ? await findOne('routes', journey.routeId) : null;
    const stops = route ? await store.list('stops') : [];
    const firstStop = route ? stops.find((stop) => stop.id === (route.stopIds || [])[0]) : null;
    return {
      valid: true,
      reference: booking.reference,
      boardingStatus: booking.boardingStatus,
      paymentStatus: booking.paymentStatus,
      checkedAt: new Date().toISOString(),
      passengerName: booking.passengerName || '',
      seat: booking.seat || '',
      ticketPrice: Number(booking.ticketPrice) || 0,
      amountPaid: Number(booking.amountPaid) || 0,
      currency: booking.currency || 'USD',
      boardingTerminal: firstStop?.name || journey?.origin || '',
      journey: journey ? {
        code: journey.code,
        origin: journey.origin,
        destination: journey.destination,
        status: journey.status,
        departureAt: journey.departureAt,
        arrivalAt: journey.arrivalAt,
        timezone: timeZoneFor(route, journey)
      } : null,
      operator: company ? { name: company.name, code: company.code, logo: company.logo || '' } : null,
      bus: bus ? { registration: bus.registration || '', code: bus.code || '', type: bus.type || '' } : null
    };
  }

  async function publicBookingStatus(reference) {
    const booking = await findBookingRecord(reference);
    if (!booking || booking.cancelled || booking.paymentStatus === 'refunded' || booking.paymentStatus === 'failed') {
      return { status: 'invalid', label: 'Invalid or Cancelled Ticket', route: null, journeyStatus: null };
    }
    const journey = await findOne('journeys', booking.journeyId);
    let journeyStatus = null;
    let route = null;
    if (journey) {
      const library = await all();
      const maps = context(library);
      const state = stateFor(journey, library, maps);
      journeyStatus = state.statusLabel;
      route = `${journey.origin} → ${journey.destination}`;
    }
    const boarded = booking.boardingStatus === 'boarded';
    return {
      status: boarded ? 'boarded' : 'not_boarded',
      label: boarded ? 'Boarded' : 'Not Yet Boarded',
      route,
      journeyStatus
    };
  }

  async function bookingSummary(journeyId) {
    const bookings = (await store.list('bookings')).filter((booking) => booking.journeyId === journeyId && booking.cancelled !== true);
    const boarded = bookings.filter((booking) => booking.boardingStatus === 'boarded').length;
    const revenueCollected = roundMoney(bookings.reduce((sum, booking) => {
      if (booking.paymentStatus === 'paid' || booking.paymentStatus === 'partial') return sum + (Number(booking.amountPaid) || 0);
      return sum;
    }, 0));
    const outstandingBalance = roundMoney(bookings.reduce((sum, booking) => {
      if (booking.paymentStatus === 'refunded') return sum;
      return sum + Math.max(0, (Number(booking.ticketPrice) || 0) - (Number(booking.amountPaid) || 0));
    }, 0));
    const refundedAmount = roundMoney(bookings.reduce((sum, booking) => {
      if (booking.paymentStatus === 'refunded') return sum + (Number(booking.refundedAmount || booking.amountPaid) || 0);
      return sum;
    }, 0));
    return {
      journeyId,
      totalPassengers: bookings.length,
      boarded,
      notBoarded: bookings.length - boarded,
      revenueCollected,
      outstandingBalance,
      refundedAmount
    };
  }

  async function allBookingSummaries() {
    const journeys = await store.list('journeys');
    const summaries = {};
    for (const journey of journeys) {
      summaries[journey.id] = await bookingSummary(journey.id);
    }
    return summaries;
  }

  return {
    init,
    isReady: () => ready,
    all,
    publicSearch,
    detail,
    positionOnly,
    publicNetwork,
    adminOverview,
    saveCompany,
    deleteCompany,
    saveBus,
    deleteBus,
    saveStop,
    deleteStop,
    saveRoute,
    deleteRoute,
    saveJourney,
    deleteJourney,
    applyDelay,
    setJourneyStatus,
    toggleJourneyVisibility,
    audit,
    createBooking,
    updateBookingPayment,
    markBookingBoarded,
    correctBookingBoarding,
    cancelBooking,
    listBookings,
    getBooking,
    getBookingPass,
    verifyBooking,
    publicBookingStatus,
    bookingSummary,
    allBookingSummaries,
    computeState: (journey, library, now) => {
      const maps = context(library);
      return stateFor(journey, library, maps, now);
    }
  };
}

/* ------------------------------------------------------------------ */
/* HTTP routes                                                         */
/* ------------------------------------------------------------------ */

function rateLimit({ windowMs = 60_000, max = 60 } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    const key = req.ip || 'unknown';
    const now = Date.now();
    const entry = hits.get(key);
    const count = entry && entry.resetAt > now ? entry.count + 1 : 1;
    hits.set(key, { count, resetAt: entry && entry.resetAt > now ? entry.resetAt : now + windowMs });
    if (hits.size > 5_000) {
      for (const [candidate, value] of hits) {
        if (value.resetAt <= now) hits.delete(candidate);
      }
    }
    if (count > max) {
      res.setHeader('Retry-After', Math.ceil(windowMs / 1000));
      return res.status(429).json({ error: 'Too many requests. Please wait a moment and try again.' });
    }
    next();
  };
}

function installBusRoutes(app, service, { requireAdmin, asyncRoute, jsonLimit = '4mb' }) {
  const publicLimiter = rateLimit({ windowMs: 60_000, max: 90 });
  const adminLimiter = rateLimit({ windowMs: 60_000, max: 180 });
  const noStore = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };
  const requireBusReady = (req, res, next) => {
    if (!service.isReady()) {
      return res.status(503).json({ error: 'Bus tracking storage is still starting. Try again in a moment.' });
    }
    next();
  };
  const gate = [requireAdmin, adminLimiter, requireBusReady, noStore];
  const json = (body) => body;

  app.get('/api/bus/search', publicLimiter, requireBusReady, noStore, asyncRoute(async (req, res) => {
    const result = await service.publicSearch(req.query || {});
    res.json(result);
  }));

  app.get('/api/bus/network', publicLimiter, requireBusReady, noStore, asyncRoute(async (req, res) => {
    res.json(await service.publicNetwork());
  }));

  app.get('/api/bus/journeys/:id', publicLimiter, requireBusReady, noStore, asyncRoute(async (req, res) => {
    res.json(await service.detail(String(req.params.id), { publicOnly: true }));
  }));

  app.get('/api/bus/journeys/:id/position', publicLimiter, requireBusReady, noStore, asyncRoute(async (req, res) => {
    res.json(await service.positionOnly(String(req.params.id)));
  }));

  app.get('/api/admin/bus/overview', gate, asyncRoute(async (req, res) => {
    res.json(await service.adminOverview());
  }));

  app.get('/api/admin/bus/journeys/:id/snapshot', gate, asyncRoute(async (req, res) => {
    res.json(await service.detail(String(req.params.id)));
  }));

  app.post('/api/admin/bus/companies', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.status(201).json({ company: await service.saveCompany(req.body || {}) });
  }));

  app.patch('/api/admin/bus/companies/:id', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.json({ company: await service.saveCompany(req.body || {}, String(req.params.id)) });
  }));

  app.delete('/api/admin/bus/companies/:id', gate, asyncRoute(async (req, res) => {
    await service.deleteCompany(String(req.params.id));
    res.json({ deleted: String(req.params.id) });
  }));

  app.post('/api/admin/bus/buses', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.status(201).json({ bus: await service.saveBus(req.body || {}) });
  }));

  app.patch('/api/admin/bus/buses/:id', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.json({ bus: await service.saveBus(req.body || {}, String(req.params.id)) });
  }));

  app.delete('/api/admin/bus/buses/:id', gate, asyncRoute(async (req, res) => {
    await service.deleteBus(String(req.params.id));
    res.json({ deleted: String(req.params.id) });
  }));

  app.post('/api/admin/bus/stops', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.status(201).json({ stop: await service.saveStop(req.body || {}) });
  }));

  app.patch('/api/admin/bus/stops/:id', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.json({ stop: await service.saveStop(req.body || {}, String(req.params.id)) });
  }));

  app.delete('/api/admin/bus/stops/:id', gate, asyncRoute(async (req, res) => {
    await service.deleteStop(String(req.params.id));
    res.json({ deleted: String(req.params.id) });
  }));

  app.post('/api/admin/bus/routes', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.status(201).json({ route: await service.saveRoute(req.body || {}) });
  }));

  app.patch('/api/admin/bus/routes/:id', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.json({ route: await service.saveRoute(req.body || {}, String(req.params.id)) });
  }));

  app.delete('/api/admin/bus/routes/:id', gate, asyncRoute(async (req, res) => {
    await service.deleteRoute(String(req.params.id));
    res.json({ deleted: String(req.params.id) });
  }));

  app.post('/api/admin/bus/journeys', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.status(201).json({ journey: await service.saveJourney(req.body || {}) });
  }));

  app.patch('/api/admin/bus/journeys/:id', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.json({ journey: await service.saveJourney(req.body || {}, String(req.params.id)) });
  }));

  app.post('/api/admin/bus/journeys/:id/delay', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.json({ journey: await service.applyDelay(String(req.params.id), req.body || {}) });
  }));

  app.post('/api/admin/bus/journeys/:id/status', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.json({ journey: await service.setJourneyStatus(String(req.params.id), req.body || {}) });
  }));

  app.post('/api/admin/bus/journeys/:id/visibility', gate, asyncRoute(async (req, res) => {
    res.json({ journey: await service.toggleJourneyVisibility(String(req.params.id), req.body?.visible !== false) });
  }));

  app.delete('/api/admin/bus/journeys/:id', gate, asyncRoute(async (req, res) => {
    await service.deleteJourney(String(req.params.id));
    res.json({ deleted: String(req.params.id) });
  }));

  // Passenger bookings, payments and boarding
  app.get('/api/admin/bus/bookings', gate, asyncRoute(async (req, res) => {
    res.json({ bookings: await service.listBookings(req.query || {}) });
  }));

  app.post('/api/admin/bus/bookings', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.status(201).json({ booking: await service.createBooking(req.body || {}, req.admin?.email) });
  }));

  app.get('/api/admin/bus/bookings/:id', gate, asyncRoute(async (req, res) => {
    res.json({ booking: await service.getBooking(String(req.params.id)) });
  }));

  app.patch('/api/admin/bus/bookings/:id/payment', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.json({ booking: await service.updateBookingPayment(String(req.params.id), req.body || {}, req.admin?.email) });
  }));

  app.post('/api/admin/bus/bookings/:id/board', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.json({ booking: await service.markBookingBoarded(String(req.params.id), req.admin?.email) });
  }));

  app.post('/api/admin/bus/bookings/:id/correct-boarding', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.json({ booking: await service.correctBookingBoarding(String(req.params.id), req.body || {}, req.admin?.email) });
  }));

  app.post('/api/admin/bus/bookings/:id/cancel', gate, expressJson(jsonLimit), asyncRoute(async (req, res) => {
    res.json({ booking: await service.cancelBooking(String(req.params.id), req.body?.reason, req.admin?.email) });
  }));

  app.get('/api/admin/bus/journeys/:id/boarding-summary', gate, asyncRoute(async (req, res) => {
    res.json({ summary: await service.bookingSummary(String(req.params.id)) });
  }));

  app.get('/api/admin/bus/boarding-summaries', gate, asyncRoute(async (req, res) => {
    res.json({ summaries: await service.allBookingSummaries() });
  }));

  // Public boarding status and boarding pass
  const bookingLimiter = rateLimit({ windowMs: 60_000, max: 30 });
  app.get('/api/bus/boarding-status/:ref', bookingLimiter, requireBusReady, noStore, asyncRoute(async (req, res) => {
    res.json(await service.publicBookingStatus(String(req.params.ref)));
  }));

  app.get('/api/bus/bookings/:ref/pass', bookingLimiter, requireBusReady, noStore, asyncRoute(async (req, res) => {
    const token = String(req.query?.token || '');
    res.json({ booking: await service.getBookingPass(String(req.params.ref), token) });
  }));

  app.get('/api/bus/bookings/:ref/verify', bookingLimiter, requireBusReady, noStore, asyncRoute(async (req, res) => {
    const token = String(req.query?.token || '');
    // Passes printed before the scan page existed point at this API path.
    // Only a client that asks for JSON gets JSON. Browsers, camera apps and
    // scanner apps go to the readable page instead.
    if (!String(req.headers.accept || '').includes('application/json')) {
      const query = new URLSearchParams({ ref: String(req.params.ref || '') });
      if (token) query.set('token', token);
      // A relative Location works behind proxies such as Render.
      res.setHeader('Location', `/bus/verify?${query.toString()}`);
      return res.status(302).end();
    }
    res.json(await service.verifyBooking(String(req.params.ref), token));
  }));

  void json;
}

// express.json is imported lazily through the app so this module stays testable.
function expressJson(limit) {
  const express = require('express');
  return express.json({ limit });
}

module.exports = {
  createBusService,
  installBusRoutes,
  initBus: async ({ pool, dataDirectory }) => {
    const service = createBusService({ pool, dataDirectory });
    await service.init();
    return service;
  },
  // Exported for the calculation tests.
  computeJourneyState,
  buildGeometry,
  fractionForPoint,
  positionAtKm,
  buildStopTimes,
  zonedToIso,
  zonedDate,
  zonedTime,
  formatZoned,
  zoneAbbreviation,
  timeZoneFor,
  DEFAULT_TIMEZONE
};
