import { formatNumeral, rational, type Rational } from './units';

/** Exact XCL numeral notation following the game's base-7 expansion rules. */
export interface NumeralDsl {
  text: string;
  kind: 'exact' | 'approximate';
  note: string;
}

function term(digit: string, exponent: number): string {
  if (exponent === 0) return digit;
  // Use dictionary identifiers where available; larger powers are valid DSL calls.
  if (Math.abs(exponent) <= 5) return `${digit}e${exponent < 0 ? 'n' : ''}${Math.abs(exponent)}`;
  return `exp(${digit} ${exponent})`;
}
function integerTerms(value: bigint): string[] {
  const digits = value.toString(7);
  return [...digits].flatMap((digit, index) =>
    digit === '0' ? [] : [term(digit, digits.length - index - 1)],
  );
}

/** Match ToBase7Exp with exact rational arithmetic instead of double/float. */
function scientific(value: Rational): NumeralDsl {
  const negative = value.numerator < 0n;
  let n = negative ? -value.numerator : value.numerator;
  let d = value.denominator;
  let exponent = 0;
  while (n >= d * 7n) {
    d *= 7n;
    exponent++;
  }
  while (n < d) {
    n *= 7n;
    exponent--;
  }
  let first = n / d;
  n = (n % d) * 7n;
  let second = n / d;
  const remainder = n % d;
  const exact = remainder === 0n;
  if ((remainder * 7n) / d >= 4n) second++;
  if (second === 7n) {
    second = 0n;
    first++;
  }
  if (first === 7n) {
    first = 1n;
    exponent++;
  }
  const words = [
    negative ? 'negative' : '',
    first.toString(),
    second === 0n ? '' : term(second.toString(), -1),
    'exp7',
    exponent < 0 ? 'negative' : '',
    ...(integerTerms(BigInt(Math.abs(exponent))).length
      ? integerTerms(BigInt(Math.abs(exponent)))
      : ['0']),
  ];
  return {
    text: words.filter(Boolean).join(' '),
    kind: exact ? 'exact' : 'approximate',
    note: exact
      ? '七幂计数法，数值精确。'
      : '按游戏规则保留两位七进制有效数字；下一位 ≥ 4 时进位。',
  };
}

/** DSL always describes the converted numeric value in Xing notation, regardless
 * of the Arabic-digit output base. Units are deliberately kept in the UI labels.
 */
export function formatNumeralDsl(value: Rational, maxDigits = 160): NumeralDsl {
  const normalized = rational(value.numerator, value.denominator);
  const magnitude = normalized.numerator < 0n ? -normalized.numerator : normalized.numerator;
  const seven = formatNumeral(normalized, 7, maxDigits);
  if (magnitude === 0n) return { text: '0', kind: 'exact', note: '零。' };
  // 词典提供 e0..e5 与 e-1..e-5：六位七进制整数和五位小数都能逐位精确书写，
  // 只有超出这些位或本身超过显示精度时才使用七幂计数法（可能按游戏规则截断）。
  if (
    magnitude >= normalized.denominator * 7n ** 6n ||
    magnitude * 7n ** 5n < normalized.denominator ||
    seven.kind === 'approximate'
  ) {
    return scientific(normalized);
  }
  const sign = normalized.numerator < 0n ? ['negative'] : [];
  const unsigned = seven.text.replace(/^-/, '');
  const [, fractional = ''] = unsigned.split('.');
  const [prefix, recurring] = fractional.split('(');
  const words = integerTerms(magnitude / normalized.denominator);
  for (let index = 0; index < prefix.length; index++) {
    if (prefix[index] !== '0') words.push(term(prefix[index], -index - 1));
  }
  if (recurring !== undefined) {
    if (prefix.endsWith('0')) {
      // No invented loop1 word or guessed shape: exact integer division is a
      // documented expression and all its terms are accepted by the DSL parser.
      return {
        text: [
          ...sign,
          ...integerTerms(magnitude),
          'divide',
          ...integerTerms(normalized.denominator),
        ].join(' '),
        kind: 'exact',
        note: '循环节前有省略的零位，使用精确分数表达（分子 divide 分母）。',
      };
    }
    if (words.length === 0) words.push('0');
    words.push('loop', ...recurring.replace(')', ''));
  }
  return {
    text: [...sign, ...words].join(' '),
    kind: 'exact',
    note:
      recurring === undefined
        ? '按七的幂从高到低书写，省略零位。'
        : 'loop 后逐位书写循环节，保留循环节内的零。',
  };
}

const MAX_DSL_EXPONENT = 4096n;
const negate = (value: Rational) => rational(-value.numerator, value.denominator);
const add = (a: Rational, b: Rational) =>
  rational(a.numerator * b.denominator + b.numerator * a.denominator, a.denominator * b.denominator);
const divideRational = (a: Rational, b: Rational) =>
  rational(a.numerator * b.denominator, a.denominator * b.numerator);
function powSeven(exponent: bigint): Rational {
  return exponent >= 0n ? rational(7n ** exponent) : rational(1n, 7n ** -exponent);
}

/** Split DSL into whitespace tokens while keeping `exp(1 6)` as one token. */
function tokenizeNumeralDsl(text: string): string[] | null {
  const tokens: string[] = [];
  let index = 0;
  const source = text.trim();
  while (index < source.length) {
    if (/\s/u.test(source[index])) {
      index++;
      continue;
    }
    if (source.startsWith('exp(', index)) {
      const end = source.indexOf(')', index);
      if (end < 0) return null;
      tokens.push(source.slice(index, end + 1).replace(/\s+/gu, ' '));
      index = end + 1;
      continue;
    }
    if (source[index] === ')') return null;
    let end = index;
    while (end < source.length && !/\s/u.test(source[end]) && source[end] !== ')') end++;
    tokens.push(source.slice(index, end));
    index = end;
  }
  return tokens.length ? tokens : null;
}

function parseNumeralTerm(token: string): { value: Rational; exponent: number } | null {
  const normalized = token.startsWith(':') ? token.slice(1) : token;
  if (/^[0-6]$/u.test(normalized))
    return { value: rational(BigInt(normalized)), exponent: 0 };
  const termMatch = /^([0-6])e(n?)(\d+)$/u.exec(normalized);
  if (termMatch) {
    const magnitude = BigInt(termMatch[3]);
    if (magnitude > MAX_DSL_EXPONENT) return null;
    const exponent = Number(magnitude) * (termMatch[2] ? -1 : 1);
    return {
      value: termMatch[2]
        ? rational(BigInt(termMatch[1]), 7n ** magnitude)
        : rational(BigInt(termMatch[1]) * 7n ** magnitude),
      exponent,
    };
  }
  const callMatch = /^exp\(([0-6])\s+(-?\d+)\)$/u.exec(token);
  if (callMatch) {
    const exponent = BigInt(callMatch[2]);
    if (exponent > MAX_DSL_EXPONENT || exponent < -MAX_DSL_EXPONENT) return null;
    return {
      value:
        exponent >= 0n
          ? rational(BigInt(callMatch[1]) * 7n ** exponent)
          : rational(BigInt(callMatch[1]), 7n ** -exponent),
      exponent: Number(exponent),
    };
  }
  return null;
}

function parseNumeralTerms(
  tokens: string[],
): { value: Rational; lastExponent: number } | null {
  if (!tokens.length) return null;
  let value = rational(0n);
  let lastExponent = 0;
  for (const token of tokens) {
    const term = parseNumeralTerm(token);
    if (!term) return null;
    value = add(value, term.value);
    lastExponent = term.exponent;
  }
  return { value, lastExponent };
}

function parseNumeralSequence(tokens: string[]): Rational | null {
  if (!tokens.length) return null;
  let sign = 1n;
  let rest = tokens;
  if (rest[0] === 'negative') {
    sign = -1n;
    rest = rest.slice(1);
    if (!rest.length) return null;
  }
  let result: Rational | null = null;
  const expIndex = rest.indexOf('exp7');
  if (expIndex >= 0) {
    const mantissa = parseNumeralTerms(rest.slice(0, expIndex));
    const exponentValue = parseNumeralSequence(rest.slice(expIndex + 1));
    if (!mantissa || !exponentValue || exponentValue.denominator !== 1n) return null;
    const exponent = exponentValue.numerator;
    if (exponent > MAX_DSL_EXPONENT || exponent < -MAX_DSL_EXPONENT) return null;
    result = rational(
      mantissa.value.numerator * (exponent >= 0n ? 7n ** exponent : 1n),
      mantissa.value.denominator * (exponent < 0n ? 7n ** -exponent : 1n),
    );
  } else {
    const divideIndex = rest.indexOf('divide');
    if (divideIndex >= 0) {
      const numerator = parseNumeralSequence(rest.slice(0, divideIndex));
      const denominator = parseNumeralSequence(rest.slice(divideIndex + 1));
      if (!numerator || !denominator || denominator.numerator === 0n) return null;
      result = divideRational(numerator, denominator);
    } else {
      const loopIndex = rest.indexOf('loop');
      if (loopIndex >= 0) {
        const prefixTokens = rest.slice(0, loopIndex);
        const digits = rest.slice(loopIndex + 1);
        const prefix = parseNumeralTerms(prefixTokens);
        if (prefix && digits.length && digits.every((digit) => /^[0-6]$/u.test(digit))) {
          const start = prefix.lastExponent - 1;
          let block = rational(0n);
          for (let index = 0; index < digits.length; index++) {
            const place = start - index;
            block = add(
              block,
              rational(BigInt(digits[index]) * (place >= 0 ? 7n ** BigInt(place) : 1n),
                place >= 0 ? 1n : 7n ** BigInt(-place)),
            );
          }
          const cycle = add(rational(1n), negate(powSeven(-BigInt(digits.length))));
          result = add(prefix.value, divideRational(block, cycle));
        }
      } else {
        result = parseNumeralTerms(rest)?.value ?? null;
      }
    }
  }
  if (!result) return null;
  return sign < 0n ? negate(result) : result;
}

/**
 * Parse the XCL numeral DSL produced by formatNumeralDsl (and the equivalent
 * base-7 sum form such as `5e3 6e2 2e1 3`). Returns null for text that is not
 * an XCL numeral, including Arabic decimals such as `10` (two digits without
 * place markers are not a valid XCL numeral).
 */
export function parseNumeralDsl(text: string): Rational | null {
  const tokens = tokenizeNumeralDsl(text);
  if (!tokens || text.length > 2048) return null;
  // Pure Arabic multi-digit numbers or units are not XCL numerals.
  if (tokens.length === 1 && /^\d+$/u.test(tokens[0]) && !/^[0-6]$/u.test(tokens[0])) return null;
  return parseNumeralSequence(tokens);
}
