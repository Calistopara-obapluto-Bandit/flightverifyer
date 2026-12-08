'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initBus } = require('../bus');

async function makeService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'busbook-'));
  const service = await initBus({ pool: null, dataDirectory: dir });
  const overview = await service.adminOverview();
  return { service, journey: overview.journeys[0] };
}

test('booking starts pending and does not issue a boarding pass', async () => {
  const { service, journey } = await makeService();
  const booking = await service.createBooking({ journeyId: journey.id, passengerName: 'Ada Lovelace', ticketPrice: 50, seat: '1A' }, 'admin');
  assert.equal(booking.paymentStatus, 'pending');
  assert.equal(booking.boardingStatus, 'not_boarded');
  await assert.rejects(() => service.getBookingPass(booking.reference, booking.qrToken), /issued only after payment/);
  const status = await service.publicBookingStatus(booking.reference);
  assert.equal(status.label, 'Not Yet Boarded');
});

test('admin payment confirmation releases the boarding pass and QR verification', async () => {
  const { service, journey } = await makeService();
  const booking = await service.createBooking({ journeyId: journey.id, passengerName: 'Grace Hopper', ticketPrice: 75, seat: '2B' }, 'admin');
  await service.updateBookingPayment(booking.id, { amountPaid: 75, paymentStatus: 'paid', paymentMethod: 'card', transactionRef: 'TX-1' }, 'admin');
  const pass = await service.getBookingPass(booking.reference, booking.qrToken);
  assert.equal(pass.passengerName, 'Grace Hopper');
  assert.equal(pass.paymentStatus, 'paid');
  const verify = await service.verifyBooking(booking.reference, booking.qrToken);
  assert.equal(verify.valid, true);
});

test('partial payment does not allow boarding', async () => {
  const { service, journey } = await makeService();
  const booking = await service.createBooking({ journeyId: journey.id, passengerName: 'Partial Payer', ticketPrice: 100, seat: '3C' }, 'admin');
  await service.updateBookingPayment(booking.id, { amountPaid: 40, paymentStatus: 'partial' }, 'admin');
  await assert.rejects(() => service.markBookingBoarded(booking.id, 'staff'), /only after payment/);
});

test('boarding confirmation and duplicate prevention', async () => {
  const { service, journey } = await makeService();
  const booking = await service.createBooking({ journeyId: journey.id, passengerName: 'Boarded Person', ticketPrice: 30, seat: '4D' }, 'admin');
  await service.updateBookingPayment(booking.id, { amountPaid: 30, paymentStatus: 'paid' }, 'admin');
  const boarded = await service.markBookingBoarded(booking.id, 'staff-a');
  assert.equal(boarded.boardingStatus, 'boarded');
  assert.equal(boarded.boardedBy, 'staff-a');
  await assert.rejects(() => service.markBookingBoarded(booking.id, 'staff-b'), /already been boarded/);
  const publicStatus = await service.publicBookingStatus(booking.reference);
  assert.equal(publicStatus.label, 'Boarded');
});

test('boarding correction records an audit trail', async () => {
  const { service, journey } = await makeService();
  const booking = await service.createBooking({ journeyId: journey.id, passengerName: 'Correct Me', ticketPrice: 30, seat: '5E' }, 'admin');
  await service.updateBookingPayment(booking.id, { amountPaid: 30, paymentStatus: 'paid' }, 'admin');
  await service.markBookingBoarded(booking.id, 'staff-a');
  const corrected = await service.correctBookingBoarding(booking.id, { reason: 'Wrong passenger scanned' }, 'supervisor');
  assert.equal(corrected.boardingStatus, 'not_boarded');
  assert.equal(corrected.boardingAudit.length, 2);
  assert.equal(corrected.boardingAudit[1].action, 'boarding.corrected');
});

test('cancelled and refunded tickets are invalid publicly', async () => {
  const { service, journey } = await makeService();
  const booking = await service.createBooking({ journeyId: journey.id, passengerName: 'Cancel Me', ticketPrice: 30, seat: '6F' }, 'admin');
  await service.cancelBooking(booking.id, 'Customer request', 'admin');
  const status = await service.publicBookingStatus(booking.reference);
  assert.equal(status.label, 'Invalid or Cancelled Ticket');
  const verify = await service.verifyBooking(booking.reference, booking.qrToken);
  assert.equal(verify.valid, false);
});

test('seat uniqueness and revenue calculation', async () => {
  const { service, journey } = await makeService();
  await service.createBooking({ journeyId: journey.id, passengerName: 'First', ticketPrice: 10, seat: '7G' }, 'admin');
  await assert.rejects(() => service.createBooking({ journeyId: journey.id, passengerName: 'Second', ticketPrice: 10, seat: '7G' }, 'admin'), /already booked/);
  const b2 = await service.createBooking({ journeyId: journey.id, passengerName: 'Second', ticketPrice: 20, seat: '8H' }, 'admin');
  await service.updateBookingPayment(b2.id, { amountPaid: 20, paymentStatus: 'paid' }, 'admin');
  const summary = await service.bookingSummary(journey.id);
  assert.equal(summary.totalPassengers, 2);
  assert.equal(summary.revenueCollected, 20);
  assert.equal(summary.outstandingBalance, 10);
});

test('public status never exposes passenger details', async () => {
  const { service, journey } = await makeService();
  const booking = await service.createBooking({ journeyId: journey.id, passengerName: 'Secret Person', ticketPrice: 5, seat: '9I' }, 'admin');
  const status = await service.publicBookingStatus(booking.reference);
  assert.equal(Object.prototype.hasOwnProperty.call(status, 'passengerName'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(status, 'passengerPhone'), false);
});
