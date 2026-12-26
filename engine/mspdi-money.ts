import { decimalPlaces, isCurrency } from './management-economics.js';
import { MAX_MINOR } from './management-types.js';

export type CostEncoding = 'mspdi' | 'chronos-legacy';
type Field = 'FixedCost' | 'Cost' | 'ActualCost' | 'RemainingCost' | 'Baseline.Cost' | 'Assignment.Cost' | 'StandardRate';

// CurrencyDigits is display precision. MSPDI currency fields count hundredths
// of one major unit even for JPY/KWD. Hourly rates use major units directly.
function shift(currency: string, field: Field, encoding: CostEncoding): number {
  if (!isCurrency(currency)) throw new Error('Moneda MSPDI desconocida.');
  return decimalPlaces(currency) - (field === 'StandardRate' || encoding === 'chronos-legacy' ? 0 : 2);
}

export function readMspdiMoney(raw: string, currency: string, field: Field, encoding: CostEncoding = 'mspdi'): number {
  let decimal = raw.trim().replace(',', '.');
  // ProjectLibre's bundled writer can emit the full exact decimal expansion
  // of a binary64 (BigDecimal(double)). Accept only that exact spelling,
  // never a near value selected with an epsilon or by monetary magnitude.
  if (/^-?[0-9]{1,20}[.][0-9]{16,100}$/.test(decimal)) {
    const binary = Number(decimal);
    if (decimal === binary.toFixed(100).replace(/0+$/, '')) decimal = String(binary);
  }
  const match = /^([+-]?)([0-9]{1,20})(?:[.]([0-9]{1,100}))?$/.exec(decimal);
  if (!match) throw new Error(`Importe inválido en ${field}.`);
  const fraction = match[3] ?? '';
  const exponent = shift(currency, field, encoding) - fraction.length;
  const numerator = BigInt(match[2]! + fraction) * 10n ** BigInt(Math.max(0, exponent));
  const divisor = 10n ** BigInt(Math.max(0, -exponent));
  if (numerator > BigInt(MAX_MINOR) * divisor) throw new Error(`${field} supera el límite económico.`);
  if (field !== 'StandardRate' && numerator % divisor !== 0n) {
    throw new Error(`${field} no se puede representar exactamente en ${currency}. Revise la escala de importación.`);
  }
  const minor = Number((2n * numerator + divisor) / (2n * divisor));
  return minor && match[1] === '-' ? -minor : minor;
}

export function writeMspdiMoney(minor: number, currency: string, field: Field): string {
  if (!Number.isSafeInteger(minor) || Math.abs(minor) > MAX_MINOR) throw new Error(`${field} fuera de límites.`);
  const places = shift(currency, field, 'mspdi');
  if (places <= 0) return String(minor * 10 ** -places);
  const digits = String(Math.abs(minor)).padStart(places + 1, '0');
  return (minor < 0 ? '-' : '') + digits.slice(0, -places) + '.' + digits.slice(-places);
}
