/* Shared US / UK / Ukraine phone validation for the browser and the server. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AiroPackPhone = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const COUNTRIES = [
    { id: 'US', label: 'United States (+1)', dial: '1' },
    { id: 'GB', label: 'United Kingdom (+44)', dial: '44' },
    { id: 'UA', label: 'Ukraine (+380)', dial: '380' }
  ];

  function digitsOf(value) {
    return String(value == null ? '' : value).replace(/\D/g, '');
  }

  function usNationalValid(national) {
    return /^[2-9]\d{2}[2-9]\d{6}$/.test(national);
  }

  function ukNationalValid(national) {
    if (!/^0\d{9,10}$/.test(national)) return false;
    if (national.startsWith('02')) return /^02[03489]\d{8}$/.test(national);
    if (national.startsWith('07')) return /^07\d{9}$/.test(national);
    if (national.startsWith('03') || national.startsWith('08') || national.startsWith('09')) {
      return /^0[389]\d{9}$/.test(national);
    }
    return /^01\d{8,9}$/.test(national);
  }

  function formatUs(national) {
    return `+1 (${national.slice(0, 3)}) ${national.slice(3, 6)}-${national.slice(6)}`;
  }

  function ukrainianNationalValid(national) {
    // Accept the national form with the trunk 0 and the raw 9/10 digit form.
    const digits = String(national || '').startsWith('0') ? String(national).slice(1) : String(national);
    return /^\d{9,10}$/.test(digits) && /^[2-9]/.test(digits);
  }

  function formatUkraine(national) {
    const sig = String(national || '').startsWith('0') ? String(national).slice(1) : String(national);
    const g1 = sig.slice(0, 3);
    const g2 = sig.slice(3, 6);
    const g3 = sig.slice(6);
    return `+380 ${g1} ${g2} ${g3}`;
  }

  function formatUk(national) {
    const subscriber = national.slice(1);
    if (national.startsWith('020')) return `+44 20 ${subscriber.slice(2, 6)} ${subscriber.slice(6)}`;
    if (national.startsWith('07')) return `+44 ${subscriber.slice(0, 4)} ${subscriber.slice(4)}`;
    if (national.startsWith('01')) return `+44 ${subscriber.slice(0, 3)} ${subscriber.slice(3, 6)} ${subscriber.slice(6)}`;
    return `+44 ${subscriber}`;
  }

  function fail(error) {
    return { valid: false, country: null, national: '', e164: '', formatted: '', error };
  }

  function normalizePhone(value, countryHint) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return fail('Enter a phone number.');
    const digits = digitsOf(raw);
    if (!digits) return fail('Enter a phone number.');
    const hint = String(countryHint || '').toUpperCase();

    if (digits.startsWith('234')) {
      return fail('Numbers from that country are not supported. Enter a US (+1), UK (+44) or Ukraine (+380) number.');
    }
    if (/^0(?:80|81|90|91|92)\d{7,8}$/.test(digits)) {
      return fail('Numbers from that country are not supported. Enter a US (+1), UK (+44) or Ukraine (+380) number.');
    }

    let country = null;
    let national = '';

    if (digits.startsWith('44') && digits.length >= 11 && digits.length <= 13) {
      country = 'GB';
      national = `0${digits.slice(2)}`;
    } else if (digits.startsWith('380') && digits.length >= 12 && digits.length <= 13) {
      country = 'UA';
      national = digits.slice(3);
    } else if (digits.startsWith('1') && digits.length === 11) {
      country = 'US';
      national = digits.slice(1);
    } else if (digits.startsWith('0')) {
      if (hint === 'UA' && ukrainianNationalValid(digits)) {
        country = 'UA';
        national = digits.slice(1);
      } else {
        country = 'GB';
        national = digits;
      }
    } else if (digits.length === 10 && usNationalValid(digits) && hint !== 'GB') {
      country = 'US';
      national = digits;
    }

    if (country === 'US') {
      if (!usNationalValid(national)) {
        return fail('Enter a valid US number, for example +1 (212) 555-0142.');
      }
      return {
        valid: true,
        country: 'US',
        national,
        e164: `+1${national}`,
        formatted: formatUs(national),
        error: ''
      };
    }

    if (country === 'GB') {
      if (!ukNationalValid(national)) {
        return fail('Enter a valid UK number, for example +44 20 7946 0182.');
      }
      return {
        valid: true,
        country: 'GB',
        national,
        e164: `+44${national.slice(1)}`,
        formatted: formatUk(national),
        error: ''
      };
    }

    if (country === 'UA') {
      if (!ukrainianNationalValid(national)) {
        return fail('Enter a valid Ukraine number, for example +380 50 1234 5678.');
      }
      return {
        valid: true,
        country: 'UA',
        national,
        e164: `+380${national}`,
        formatted: formatUkraine(national),
        error: ''
      };
    }

    return fail('Use a US (+1), UK (+44) or Ukraine (+380) phone number.');
  }

  function isValidPhone(value, countryHint) {
    return normalizePhone(value, countryHint).valid;
  }

  function formatPhone(value, countryHint) {
    const result = normalizePhone(value, countryHint);
    return result.valid ? result.formatted : String(value == null ? '' : value).trim();
  }

  return { COUNTRIES, normalizePhone, isValidPhone, formatPhone, digitsOf };
}));
