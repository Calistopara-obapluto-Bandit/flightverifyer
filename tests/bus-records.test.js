'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { createBusService } = require('../bus');

async function freshService() {
  const dir = path.join(os.tmpdir(), `bus-records-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const service = createBusService({ dataDirectory: dir });
  await service.init();
  return service;
}

test('Esperia Travel, its fleet and the Kyiv–Athens route are seeded', async () => {
  const service = await freshService();
  const lib = await service.all();

  const esp = lib.companies.find((company) => company.code === 'ESP');
  assert.ok(esp, 'Esperia Travel company exists');
  assert.equal(esp.name, 'Esperia Travel');
  assert.deepEqual(esp.operatingCountries, ['Ukraine', 'Greece']);
  assert.equal(esp.website, 'https://www.esperiatravel.com/');

  const espBuses = lib.buses.filter((bus) => bus.companyId === esp.id);
  assert.equal(espBuses.length, 3);
  assert.deepEqual(espBuses.map((bus) => [bus.code, bus.capacity]), [['ESP-01', 65], ['ESP-02', 63], ['ESP-03', 61]]);
  for (const bus of espBuses) {
    assert.equal(bus.type, 'Luxury touring coach');
  }

  const route = lib.routes.find((entry) => entry.code === 'ESP-01');
  assert.ok(route, 'Kyiv–Athens route exists');
  assert.equal(route.name, 'Kyiv – Athens International Express');
  assert.equal(route.companyId, esp.id);
  assert.equal(route.timezone, 'Europe/Kyiv');
  assert.equal(route.distanceKm, 1487);
  assert.equal(route.durationMin, 2520);
  assert.deepEqual(route.stopIds.map((id) => lib.stops.find((stop) => stop.id === id).code), ['KYV-UAH', 'ATH-GRC']);
  assert.equal(lib.routes.filter((entry) => entry.companyId === esp.id).length, 1);
});


test('company phone validation accepts Ukrainian numbers and rejects unsupported ones', async () => {
  const service = await freshService();
  const created = await service.saveCompany({ code: 'TSTUA', name: 'Test Ukraine', phone: '+380 50 1234 5678' });
  assert.equal(created.phone, '+380 501 234 5678');

  await assert.rejects(
    () => service.saveCompany({ code: 'TBAD', name: 'Bad Phone', phone: '2348035550142' }),
    /Enter a valid US/
  );
});
