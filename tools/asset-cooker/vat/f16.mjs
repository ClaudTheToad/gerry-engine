/**
 * Hand-rolled IEEE-754 binary64 -> binary16 Round-to-Nearest-Ties-to-Even (RNE) encoder
 * and binary16 -> float64 decoder (`tools/asset-cooker/vat`).
 *
 * Avoids `Math.fround` intermediate float32 conversion so double-rounding on exact RNE ties
 * never occurs. Rejects non-finite (`NaN`, `Infinity`) inputs explicitly.
 */

const f64Buf = new ArrayBuffer(8);
const f64Dv = new DataView(f64Buf);

/**
 * Encodes a finite float64 number into IEEE-754 binary16 bits (`0..65535`) using exact
 * Round-to-Nearest-Ties-to-Even directly from the 64-bit representation.
 *
 * @param {number} value
 * @returns {number} Unsigned 16-bit half-float bit pattern
 */
export function encodeF16Rne(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Non-finite value cannot be encoded to IEEE f16: ${value}`);
  }

  f64Dv.setFloat64(0, value, false);
  const hi = f64Dv.getUint32(0, false);
  const lo = f64Dv.getUint32(4, false);

  const sign = (hi >>> 31) & 1;
  const exp64 = (hi >>> 20) & 0x7ff;
  const fracHi = hi & 0xfffff; // top 20 bits of 52-bit fraction
  const fracLo = lo; // bottom 32 bits of 52-bit fraction

  // Zero or binary64 subnormal (< 2^-1022) -> signed f16 zero
  if (exp64 === 0) {
    return sign << 15;
  }

  // Unbiased exponent e = exp64 - 1023; biased binary16 exponent = e + 15
  let exp16 = exp64 - 1023 + 15;

  if (exp16 >= 31) {
    // Overflow to +/- Infinity in IEEE-754 f16
    return (sign << 15) | 0x7c00;
  }

  if (exp16 >= 1) {
    // Normal binary16: top 10 bits of fracHi
    let mant = fracHi >>> 10;
    const roundBit = (fracHi >>> 9) & 1;
    const sticky = (fracHi & 0x1ff) !== 0 || fracLo !== 0;
    if (roundBit && (sticky || (mant & 1) !== 0)) {
      mant += 1;
      if (mant === 1024) {
        mant = 0;
        exp16 += 1;
        if (exp16 >= 31) {
          return (sign << 15) | 0x7c00;
        }
      }
    }
    return (sign << 15) | (exp16 << 10) | mant;
  }

  // Subnormal binary16 or underflow to zero (exp16 <= 0)
  // Full 21-bit upper significand with implicit 1 at bit 20
  const sigHi = 0x100000 | fracHi;
  const shift = 11 - exp16; // >= 11

  if (shift > 21) {
    // Strictly smaller than 2^-25 -> rounds to signed zero
    return sign << 15;
  }

  let mant = sigHi >>> shift;
  const roundBit = (sigHi >>> (shift - 1)) & 1;
  const lowMask = (1 << (shift - 1)) - 1;
  const sticky = (sigHi & lowMask) !== 0 || fracLo !== 0;

  if (roundBit && (sticky || (mant & 1) !== 0)) {
    mant += 1;
    if (mant === 1024) {
      // Rounded up to minimum normal half-float (exp16 = 1, mant = 0)
      return (sign << 15) | 0x0400;
    }
  }

  return (sign << 15) | mant;
}

/**
 * Encodes a finite VAT delta scalar to IEEE f16, normalizing `-0` to `+0` and
 * rejecting values overflowing finite binary16 range (`|x| > 65504` / rounding to Inf).
 */
export function encodeVatF16(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Non-finite VAT position delta: ${value}`);
  }
  if (value === 0) return 0; // canonical +0.0 (avoids -0.0 bit drift)
  const bits = encodeF16Rne(value);
  if ((bits & 0x7fff) === 0x7c00) {
    throw new Error(`VAT position delta (${value}) overflows finite IEEE f16 range (+/- 65504).`);
  }
  if ((bits & 0x7fff) === 0) return 0;
  return bits;
}

/**
 * Decodes a 16-bit IEEE-754 binary16 pattern back into an exact JS float64.
 */
export function decodeF16(bits) {
  const u16 = bits & 0xffff;
  const sign = (u16 & 0x8000) !== 0 ? -1 : 1;
  const exp = (u16 >>> 10) & 0x1f;
  const frac = u16 & 0x3ff;

  if (exp === 0) {
    if (frac === 0) return sign < 0 ? -0 : 0;
    return sign * (frac * 2 ** -24);
  }
  if (exp === 0x1f) {
    return frac === 0 ? sign * Infinity : NaN;
  }
  return sign * ((1 + frac / 1024) * 2 ** (exp - 15));
}
