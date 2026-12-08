'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  computeJourneyState,
  buildGeometry,
  positionAtKm,
  buildStopTimes,
  zonedToIso
} = require('../bus');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const route = {
  id: 'rte_test0001',
  code: 'TEST-1',
  name: 'Northeast corridor',
  timezone: 'America/New_York',
  path: [[40.757, -73.99], [41.0, -73.5], [41.8, -72.7], [42.35, -71.06]],
  stopIds: ['stp_a', 'stp_b', 'stp_c', 'stp_d'],
  distanceKm: 120,
  durationMin: 120
};

const stops = [
  { id: 'stp_a', name: 'New York · Port Authority Terminal', lat: 40.757, lng: -73.99, code: 'NYC-PAB', address: '', city: 'New York' },
  { id: 'stp_b', name: 'New Haven · Union Station', lat: 41.0, lng: -73.5, code: 'NHV-UNI', address: '', city: 'New Haven' },
  { id: 'stp_c', name: 'Hartford · Union Station', lat: 41.8, lng: -72.7, code: 'HFD-UNI', address: '', city: 'Hartford' },
  { id: 'stp_d', name: 'Boston · South Station', lat: 42.35, lng: -71.06, code: 'BOS-SOU', address: '', city: 'Boston' }
];

function journeyFor(departure, arrival, extra = {}) {
  return {
    id: 'jrn_test0001',
    code: 'JRN-TEST0001',
    companyId: 'cmp_test0001',
    busId: 'bus_test0001',
    routeId: route.id,
    origin: stops[0].name,
    destination: stops[3].name,
    departureAt: departure,
    arrivalAt: arrival,
    scheduledArrivalAt: arrival,
    stopTimes: buildStopTimes(route, departure, arrival, stops),
    status: 'scheduled',
    publicVisible: true,
    ...extra
  };
}

const company = { id: 'cmp_test0001', name: 'Test Coaches', code: 'TST', active: true };
const bus = { id: 'bus_test0001', code: 'BUS-1', registration: 'NY-4821-AB', type: 'Coach', capacity: 50, active: true };

function stateAt(journey, now) {
  return computeJourneyState({ journey, company, bus, route, stops, now });
}

test('US Eastern wall-clock times convert to UTC across daylight saving boundaries', () => {
  assert.equal(zonedToIso('2026-12-09', '08:00', 'America/New_York'), '2026-12-09T13:00:00.000Z');
  assert.equal(zonedToIso('2026-12-09', '22:30', 'America/New_York'), '2026-12-10T03:30:00.000Z');
  assert.equal(zonedToIso('2026-07-09', '08:00', 'America/New_York'), '2026-07-09T12:00:00.000Z');
  assert.equal(zonedToIso('nonsense', '08:00', 'America/New_York'), null);
});

test('UK wall-clock times convert to UTC across daylight saving boundaries', () => {
  assert.equal(zonedToIso('2026-12-09', '08:00', 'Europe/London'), '2026-12-09T08:00:00.000Z');
  assert.equal(zonedToIso('2026-12-09', '22:30', 'Europe/London'), '2026-12-09T22:30:00.000Z');
  assert.equal(zonedToIso('2026-07-09', '08:00', 'Europe/London'), '2026-07-09T07:00:00.000Z');
});

test('a journey before departure holds the bus at the departure terminal', () => {
  const departure = Date.now() + 2 * HOUR;
  const journey = journeyFor(new Date(departure).toISOString(), new Date(departure + 2 * HOUR).toISOString());
  const state = stateAt(journey, departure - HOUR);
  assert.equal(state.status, 'scheduled');
  assert.equal(state.progressPct, 0);
  assert.equal(state.position.lat, route.path[0][0]);
  assert.equal(state.position.lng, route.path[0][1]);
  assert.equal(state.nextStop.name, stops[0].name);
  assert.ok(state.remainingMinutes > 170);
});

test('at the exact departure timestamp the journey is in transit at the first point', () => {
  const departure = Date.parse('2026-12-09T13:00:00.000Z');
  const journey = journeyFor(new Date(departure).toISOString(), new Date(departure + 2 * HOUR).toISOString());
  const state = stateAt(journey, departure);
  assert.equal(state.status, 'in_transit');
  assert.equal(state.progressPct, 0);
  assert.equal(state.position.lat, route.path[0][0]);
  assert.equal(state.position.lng, route.path[0][1]);
});

test('mid-journey progress is timestamp based and distance weighted', () => {
  const departure = Date.parse('2026-12-09T13:00:00.000Z');
  const journey = journeyFor(new Date(departure).toISOString(), new Date(departure + 2 * HOUR).toISOString());
  const state = stateAt(journey, departure + HOUR);
  assert.equal(state.status, 'in_transit');
  assert.equal(state.progressPct, 50);
  assert.ok(state.position.lat > route.path[0][0]);
  assert.ok(state.position.lat < route.path[3][0]);

  // Distance weighting: the midpoint of a polyline with uneven legs is not the
  // midpoint of its bounding box.
  const uneven = {
    id: 'rte_test0002',
    path: [[0, 0], [0, 0.3], [0, 1]],
    stopIds: [],
    distanceKm: 111,
    durationMin: 120
  };
  const geometry = buildGeometry(uneven);
  const midpoint = positionAtKm(geometry, geometry.totalKm / 2);
  assert.ok(midpoint.lng > 0.45, `expected to be past the first long leg, got ${midpoint.lng}`);
  assert.ok(midpoint.lng < 0.55);
});

test('the bus reaches the destination at the expected arrival time and stays there', () => {
  const departure = Date.parse('2026-12-09T13:00:00.000Z');
  const arrival = departure + 2 * HOUR;
  const journey = journeyFor(new Date(departure).toISOString(), new Date(arrival).toISOString());

  const atArrival = stateAt(journey, arrival);
  assert.equal(atArrival.status, 'completed');
  assert.equal(atArrival.progressPct, 100);
  assert.equal(atArrival.position.lat, route.path[3][0]);
  assert.equal(atArrival.position.lng, route.path[3][1]);
  assert.equal(atArrival.remainingMinutes, 0);
  assert.equal(atArrival.confirmed, false);
  assert.match(atArrival.statusLabel, /AWAITING CONFIRMATION/);

  const later = stateAt(journey, arrival + 3 * HOUR);
  assert.equal(later.status, 'completed');
  assert.equal(later.progressPct, 100);
  assert.equal(later.position.lat, route.path[3][0]);
});

test('an administrator-confirmed arrival is labelled differently from a schedule that merely elapsed', () => {
  const departure = Date.parse('2026-12-09T13:00:00.000Z');
  const arrival = departure + 2 * HOUR;
  const journey = journeyFor(new Date(departure).toISOString(), new Date(arrival).toISOString(), {
    status: 'completed',
    confirmedArrivalAt: new Date(arrival + 5 * MINUTE).toISOString()
  });
  const state = stateAt(journey, arrival + HOUR);
  assert.equal(state.status, 'completed');
  assert.equal(state.confirmed, true);
  assert.equal(state.statusLabel, 'ARRIVAL CONFIRMED');
});

test('overnight journeys use explicit dates, not a clock-only comparison', () => {
  const departure = Date.parse('2026-12-10T02:30:00.000Z');
  const arrival = Date.parse('2026-12-10T10:00:00.000Z');
  const journey = journeyFor(new Date(departure).toISOString(), new Date(arrival).toISOString());
  assert.equal((arrival - departure) / HOUR, 7.5);

  const overnight = stateAt(journey, Date.parse('2026-12-10T06:15:00.000Z'));
  assert.equal(overnight.status, 'in_transit');
  assert.ok(overnight.progressPct > 49 && overnight.progressPct < 51);
  assert.ok(overnight.nextStop);
});

test('a delayed journey keeps its original scheduled arrival and measured delay', () => {
  const departure = Date.parse('2026-12-09T13:00:00.000Z');
  const scheduledArrival = departure + 2 * HOUR;
  const delayedArrival = scheduledArrival + 30 * MINUTE;
  const journey = journeyFor(new Date(departure).toISOString(), new Date(delayedArrival).toISOString(), {
    status: 'delayed',
    delayed: true,
    delayMinutes: 30,
    delayReason: 'Road works',
    scheduledArrivalAt: new Date(scheduledArrival).toISOString()
  });
  const state = stateAt(journey, departure + HOUR);
  assert.equal(state.status, 'in_transit');
  assert.equal(state.delayed, true);
  assert.equal(state.delayMinutes, 30);
  assert.equal(state.remainingMinutes, 90);
  assert.match(state.statusLabel, /DELAYED/);
  assert.equal(state.scheduledArrivalAt, new Date(scheduledArrival).toISOString());
});

test('a cancelled journey publishes no movement and says it was cancelled', () => {
  const departure = Date.parse('2026-12-09T13:00:00.000Z');
  const journey = journeyFor(new Date(departure).toISOString(), new Date(departure + 2 * HOUR).toISOString(), {
    status: 'cancelled',
    cancelReason: 'Vehicle withdrawn'
  });
  const state = stateAt(journey, departure + HOUR);
  assert.equal(state.status, 'cancelled');
  assert.equal(state.statusLabel, 'CANCELLED');
  assert.equal(state.progressPct, 0);
  assert.equal(state.position.lat, route.path[0][0]);
});

test('an invalid schedule is reported instead of inventing a position', () => {
  const departure = Date.parse('2026-12-09T13:00:00.000Z');
  const journey = journeyFor(new Date(departure).toISOString(), new Date(departure - HOUR).toISOString());
  const state = stateAt(journey, departure);
  assert.equal(state.status, 'invalid');
  assert.equal(state.valid, false);
  assert.equal(state.statusLabel, 'SCHEDULE UNAVAILABLE');
  assert.equal(state.stops.length, 0);
});

test('stops follow their configured order and carry estimated arrival and departure times', () => {
  const departure = Date.parse('2026-12-09T13:00:00.000Z');
  const arrival = departure + 2 * HOUR;
  const journey = journeyFor(new Date(departure).toISOString(), new Date(arrival).toISOString());
  const state = stateAt(journey, departure + 30 * MINUTE);
  assert.equal(state.stops.length, 4);
  assert.deepEqual(state.stops.map((stop) => stop.id), stops.map((stop) => stop.id));
  for (const stop of state.stops) {
    assert.ok(Date.parse(stop.arrivalAt) >= departure);
    assert.ok(Date.parse(stop.arrivalAt) <= arrival);
    assert.ok(Date.parse(stop.departureAt) >= Date.parse(stop.arrivalAt));
  }
  assert.equal(state.stops[0].status, 'completed');
  assert.ok(state.nextStop);
  assert.ok(Date.parse(state.nextStop.arrivalAt) > departure + 30 * MINUTE);
  assert.ok(state.distanceTotalKm > 0);
  assert.ok(state.distanceTravelledKm > 0);
});

test('progress is clamped and does not depend on the process clock', () => {
  const departure = Date.parse('2026-12-09T13:00:00.000Z');
  const arrival = departure + HOUR;
  const journey = journeyFor(new Date(departure).toISOString(), new Date(arrival).toISOString());
  assert.equal(stateAt(journey, departure - 24 * HOUR).progressPct, 0);
  assert.equal(stateAt(journey, arrival + 24 * HOUR).progressPct, 100);
  assert.equal(stateAt(journey, departure + 30 * MINUTE).progressPct, 50);
  assert.equal(stateAt(journey, departure + 30 * MINUTE).serverTime, new Date(departure + 30 * MINUTE).toISOString());
});
