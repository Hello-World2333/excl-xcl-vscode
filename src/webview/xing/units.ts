/**
 * Exact conversion for the game's human/Xing quantities and base-10/base-7 numerals.
 * Evidence: Global.cs HumanUnitToAlienUnit and ToBase7; newalien.txt; dictionary unit entries.
 *
 * 数据模型按“量纲 → 两侧单位表 → 共同基准单位”组织：
 * 每个单位只有一个相对基准单位的比例因子，换算时先化到基准再除以目标单位因子。
 * 这样人类侧与兴人侧是两张独立的单位表，任意两侧单位的组合都在同一量纲内有定义，
 * 页面和选区换算不必再把“换算分支行”伪装成“单位”。
 */
export interface Rational {
  numerator: bigint;
  denominator: bigint;
}
export type NumeralBase = 7 | 10;
export type UnitDirection = 'human-to-xing' | 'xing-to-human';
export type UnitSide = 'human' | 'xing';

function gcd(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a;
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}
export function rational(numerator: bigint, denominator = 1n): Rational {
  if (denominator === 0n) throw new Error('分母不能为零');
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  const divisor = gcd(numerator, denominator);
  return { numerator: numerator / divisor, denominator: denominator / divisor };
}
const multiply = (a: Rational, b: Rational) =>
  rational(a.numerator * b.numerator, a.denominator * b.denominator);
const divide = (a: Rational, b: Rational) =>
  rational(a.numerator * b.denominator, a.denominator * b.numerator);
const invert = (a: Rational) => rational(a.denominator, a.numerator);
const power = (a: Rational, exponent: number) =>
  rational(a.numerator ** BigInt(exponent), a.denominator ** BigInt(exponent));

/** Parentheses mark a repeating fractional block: 0.(3) in base 7 is 1/2. */
export function parseNumeral(text: string, base: NumeralBase): Rational {
  if (base !== 7 && base !== 10) throw new Error('仅支持十进制和七进制');
  const input = text.trim();
  if (input.length > 2048) throw new Error('输入最多 2048 个字符');
  const match = /^([+-]?)(\d*)(?:\.(\d*)(?:\((\d+)\))?)?$/.exec(input);
  if (!match || !(match[2] || match[3] || match[4]))
    throw new Error('请输入数字；循环小数可写为 0.(3)，不支持科学计数法');
  const [, sign, integer, fraction = '', repeat = ''] = match;
  if ([...integer, ...fraction, ...repeat].some((digit) => Number(digit) >= base)) {
    throw new Error(base === 7 ? '七进制只能使用数字 0–6' : '十进制只能使用数字 0–9');
  }
  const radix = BigInt(base);
  const digits = (value: string) => [...value].reduce((n, digit) => n * radix + BigInt(digit), 0n);
  const scale = radix ** BigInt(fraction.length);
  const finiteNumerator = digits(integer) * scale + digits(fraction);
  let result = rational(finiteNumerator, scale);
  if (repeat) {
    const cycle = radix ** BigInt(repeat.length) - 1n;
    result = rational(finiteNumerator * cycle + digits(repeat), scale * cycle);
  }
  return sign === '-' ? rational(-result.numerator, result.denominator) : result;
}

export interface FormattedNumeral {
  text: string;
  kind: 'finite' | 'repeating' | 'approximate';
  /** Always exact; both integers in this fraction are decimal. */
  exactFraction: string;
  fractionalDigits: number;
}
export function formatNumeral(
  value: Rational,
  base: NumeralBase,
  maxDigits = 160,
): FormattedNumeral {
  if (base !== 7 && base !== 10) throw new Error('仅支持十进制和七进制');
  if (!Number.isInteger(maxDigits) || maxDigits < 1 || maxDigits > 1000)
    throw new Error('显示精度须为 1–1000 位');
  const { numerator, denominator } = rational(value.numerator, value.denominator);
  const magnitude = numerator < 0n ? -numerator : numerator;
  const whole = (magnitude / denominator).toString(base);
  const sign = numerator < 0n ? '-' : '';
  let remainder = magnitude % denominator;
  let fraction = '';
  const seen = new Map<bigint, number>();
  let kind: FormattedNumeral['kind'] = 'finite';
  let cycleStart: number | undefined;
  while (remainder !== 0n) {
    const previous = seen.get(remainder);
    if (previous !== undefined) {
      cycleStart = previous;
      kind = 'repeating';
      break;
    }
    if (fraction.length >= maxDigits) {
      kind = 'approximate';
      break;
    }
    seen.set(remainder, fraction.length);
    remainder *= BigInt(base);
    fraction += (remainder / denominator).toString(base);
    remainder %= denominator;
  }
  const fractionalDigits = fraction.length;
  if (cycleStart !== undefined)
    fraction = `${fraction.slice(0, cycleStart)}(${fraction.slice(cycleStart)})`;
  const text = `${sign}${whole}${fraction ? `.${fraction}` : ''}${kind === 'approximate' ? '…' : ''}`;
  return {
    text,
    kind,
    exactFraction: denominator === 1n ? numerator.toString() : `${numerator}/${denominator}`,
    fractionalDigits,
  };
}

export interface Unit {
  id: string;
  /** 面向用户的中文单位名，不带换算证据或代码注释。 */
  name: string;
  /** 单位符号或 XCL 写法。 */
  symbol: string;
  /** 1 个该单位等于多少个量纲基准单位。 */
  factor: Rational;
  evidence: string;
  /** Xing 单位对应的 XCL 词或表达式。 */
  xcl?: string;
  /** 选区换算可识别的写法；符号、名称、id 会自动加入。 */
  aliases?: readonly string[];
}

export interface Quantity {
  id: string;
  label: string;
  /** 该量纲统一使用的基准单位（通常是人类侧第一个单位）。 */
  baseUnitId: string;
  human: readonly Unit[];
  xing: readonly Unit[];
  /** 默认的人类侧 / 兴人侧单位。 */
  defaultHumanId: string;
  defaultXingId: string;
  /** 选区里某个人类单位默认换到的兴人单位；未列出的用 defaultXingId。 */
  selectionTargets?: Readonly<Record<string, string>>;
  /** 选区里某个兴人单位默认换回的人类单位；未列出的用 defaultHumanId。 */
  humanTargets?: Readonly<Record<string, string>>;
}

const unit = (
  id: string,
  name: string,
  symbol: string,
  factor: Rational,
  lines: string,
  aliases: readonly string[] = [],
  xcl?: string,
): Unit => ({
  id,
  name,
  symbol,
  factor,
  evidence: `游戏 Global.cs · HumanUnitToAlienUnit · ${lines} 行`,
  xcl,
  aliases,
});

const length = rational(250n, 399n); // 1 / 1.596
const time = rational(25n, 16n); // 1 / 0.64
const mass = multiply(power(length, 3), rational(343n, 1000n));
const area = power(length, 2);
const volume = power(length, 3);
const speed = divide(length, time);
const acceleration = divide(length, power(time, 2));
const force = multiply(mass, acceleration);
const energy = multiply(mass, power(speed, 2));
const temperature = rational(49n, 100n);
const permeability = rational(10000000n, 7n ** 9n);

/** 单对人类/兴人单位的量纲：基准是人类单位，兴人单位因子为原分支比例的倒数。 */
function pairedQuantity(spec: {
  id: string;
  label: string;
  humanName: string;
  humanSymbol: string;
  humanAliases: string[];
  xingName: string;
  xingSymbol: string;
  xingAliases: string[];
  /** human numeric value × factor = xing numeric value */
  factor: Rational;
  lines: string;
  xcl?: string;
}): Quantity {
  const humanId = spec.id;
  const xingId = `x-${spec.id}`;
  return {
    id: spec.id,
    label: spec.label,
    baseUnitId: humanId,
    human: [
      unit(humanId, spec.humanName, spec.humanSymbol, rational(1n), spec.lines, spec.humanAliases),
    ],
    xing: [
      unit(
        xingId,
        spec.xingName,
        spec.xingSymbol,
        invert(spec.factor),
        spec.lines,
        spec.xingAliases,
        spec.xcl,
      ),
    ],
    defaultHumanId: humanId,
    defaultXingId: xingId,
  };
}

export const QUANTITIES: readonly Quantity[] = [
  {
    id: 'length',
    label: '长度',
    baseUnitId: 'm',
    human: [
      unit('m', '米', 'm', rational(1n), '1819–1822', ['米', 'm']),
    ],
    xing: [
      unit('meter', '兴人长度', 'meter', invert(length), '1819–1822', ['兴人长度'], 'meter'),
      unit(
        'ar',
        '兴人天文长度',
        'ar',
        multiply(invert(length), rational(4375000000n)),
        '1823–1826',
        ['兴人天文长度', '天文长度'],
      ),
    ],
    defaultHumanId: 'm',
    defaultXingId: 'meter',
    selectionTargets: { m: 'meter' },
    humanTargets: { meter: 'm', ar: 'm' },
  },
  {
    id: 'area',
    label: '面积',
    baseUnitId: 'm2',
    human: [
      unit('m2', '平方米', 'm²', rational(1n), '1827–1830', ['m2', 'm²', 'm^2', '平方米']),
    ],
    xing: [
      unit('x-m2', '兴人面积', 'meter²', invert(area), '1827–1830', ['兴人面积'], 'meter2'),
    ],
    defaultHumanId: 'm2',
    defaultXingId: 'x-m2',
  },
  {
    id: 'volume',
    label: '体积',
    baseUnitId: 'm3',
    human: [
      unit('m3', '立方米', 'm³', rational(1n), '1831–1834', ['m3', 'm³', 'm^3', '立方米']),
    ],
    xing: [
      unit('x-m3', '兴人体积', 'meter³', invert(volume), '1831–1834', ['兴人体积'], 'meter3'),
    ],
    defaultHumanId: 'm3',
    defaultXingId: 'x-m3',
  },
  {
    id: 'mass',
    label: '质量',
    baseUnitId: 'kg',
    human: [
      unit('kg', '千克', 'kg', rational(1n), '1835–1838', ['千克', '公斤']),
    ],
    xing: [
      unit('x-kg', '兴人质量', 'kg', invert(mass), '1835–1838', ['兴人质量'], 'kg'),
    ],
    defaultHumanId: 'kg',
    defaultXingId: 'x-kg',
  },
  {
    id: 'time',
    label: '时间',
    baseUnitId: 's',
    human: [
      unit('s', '秒', 's', rational(1n), '1839–1842', ['秒']),
      unit('min', '分', 'min', rational(60n), '1843–1846', ['分', '分钟']),
      unit('h', '小时', 'h', rational(3600n), '1847–1850', ['小时', '时']),
      unit('d', '天', 'd', rational(86400n), '1851–1854', ['天', '日']),
    ],
    xing: [
      unit('x-sec', '兴人秒', 'sec', invert(time), '1839–1842', ['兴人秒'], 'sec'),
      unit(
        'x-min',
        '兴人分',
        'minute',
        multiply(invert(time), rational(49n)),
        '1843–1846, 2281–2284',
        ['兴人分'],
        'minute',
      ),
      unit(
        'x-hour',
        '兴人时',
        'hour',
        multiply(invert(time), rational(49n ** 2n)),
        '1847–1850',
        ['兴人时'],
        'hour',
      ),
      unit(
        'x-day',
        '兴人日',
        'day',
        multiply(invert(time), rational(49n ** 3n)),
        '1851–1854',
        ['兴人日'],
        'day',
      ),
    ],
    defaultHumanId: 's',
    defaultXingId: 'x-sec',
    selectionTargets: { s: 'x-sec', min: 'x-min', h: 'x-hour', d: 'x-day' },
    humanTargets: { 'x-sec': 's', 'x-min': 'min', 'x-hour': 'h', 'x-day': 'd' },
  },
  {
    id: 'calendar',
    label: '历法',
    baseUnitId: 'cal-day',
    human: [
      unit('cal-day', '天（历法）', 'cal-d', rational(1n), '1875–1890', ['历法天', 'cal-d', 'cal-day']),
      unit('year', '年', 'a', rational(1461n, 4n), '1883–1890', ['年', 'year']),
    ],
    xing: [
      unit('week', '兴人周', 'week', rational(61n, 10n), '1875–1878', ['兴人周', '星期'], 'week'),
      unit('month', '兴人月', 'month', rational(241n, 20n), '1879–1882, 2302–2305', ['兴人月'], 'month'),
      unit('x-year', '兴人年', 'year', rational(490n), '1883–1886', ['兴人年'], 'year'),
      unit('century', '兴人世纪', 'century', rational(24010n), '1887–1890', ['兴人世纪'], 'century'),
    ],
    defaultHumanId: 'cal-day',
    defaultXingId: 'week',
    selectionTargets: { 'cal-day': 'week', year: 'x-year' },
    humanTargets: { week: 'cal-day', month: 'cal-day', 'x-year': 'year', century: 'cal-day' },
  },
  pairedQuantity({
    id: 'mps',
    label: '速度',
    humanName: '米每秒',
    humanSymbol: 'm/s',
    humanAliases: ['mps', '米每秒'],
    xingName: '兴人速度',
    xingSymbol: 'meter/sec',
    xingAliases: ['兴人速度'],
    factor: speed,
    lines: '1855–1858',
    xcl: 'mps',
  }),
  pairedQuantity({
    id: 'mps2',
    label: '加速度',
    humanName: '米每二次方秒',
    humanSymbol: 'm/s²',
    humanAliases: ['mps2', 'm/s²', 'm/s^2', '米每二次方秒'],
    xingName: '兴人加速度',
    xingSymbol: 'meter/sec²',
    xingAliases: ['兴人加速度'],
    factor: acceleration,
    lines: '1859–1862',
    xcl: 'mps sec_1',
  }),
  pairedQuantity({
    id: 'n',
    label: '力',
    humanName: '牛顿',
    humanSymbol: 'N',
    humanAliases: ['n', 'N', '牛顿'],
    xingName: '兴人力',
    xingSymbol: 'newton',
    xingAliases: ['兴人力'],
    factor: force,
    lines: '1863–1866',
    xcl: 'newton',
  }),
  pairedQuantity({
    id: 'pa',
    label: '压强',
    humanName: '帕斯卡',
    humanSymbol: 'Pa',
    humanAliases: ['pa', 'Pa', '帕斯卡'],
    xingName: '兴人压强',
    xingSymbol: 'pa',
    xingAliases: ['兴人压强'],
    factor: divide(force, area),
    lines: '1867–1870',
    xcl: 'pa',
  }),
  pairedQuantity({
    id: 'kgpm3',
    label: '密度',
    humanName: '千克每立方米',
    humanSymbol: 'kg/m³',
    humanAliases: ['kgpm3', 'kg/m³', 'kg/m^3', '千克每立方米'],
    xingName: '兴人密度',
    xingSymbol: 'kg/meter³',
    xingAliases: ['兴人密度'],
    factor: divide(mass, volume),
    lines: '1871–1874',
    xcl: 'kg meter_3',
  }),
  pairedQuantity({
    id: 'j',
    label: '能量',
    humanName: '焦耳',
    humanSymbol: 'J',
    humanAliases: ['j', 'J', '焦耳'],
    xingName: '兴人能量',
    xingSymbol: 'joul',
    xingAliases: ['兴人能量'],
    factor: energy,
    lines: '1921–1922',
    xcl: 'joul',
  }),
  pairedQuantity({
    id: 'w',
    label: '功率',
    humanName: '瓦特',
    humanSymbol: 'W',
    humanAliases: ['w', 'W', '瓦特'],
    xingName: '兴人功率',
    xingSymbol: 'watt',
    xingAliases: ['兴人功率'],
    factor: divide(energy, time),
    lines: '1923–1924',
    xcl: 'watt',
  }),
  pairedQuantity({
    id: 'js',
    label: '作用量',
    humanName: '焦耳·秒',
    humanSymbol: 'J·s',
    humanAliases: ['js', 'J·s', 'j·s', '焦耳·秒'],
    xingName: '兴人作用量',
    xingSymbol: 'joul·sec',
    xingAliases: ['兴人作用量'],
    factor: multiply(energy, time),
    lines: '1891–1894',
    xcl: 'joul sec',
  }),
  pairedQuantity({
    id: 'cel',
    label: '摄氏温度',
    humanName: '摄氏度',
    humanSymbol: '°C',
    humanAliases: ['cel', '°C', '℃', '摄氏度', '摄氏温差'],
    xingName: '兴人温度或同尺度温差',
    xingSymbol: 'cel',
    xingAliases: ['兴人温度', '兴人温差'],
    factor: temperature,
    lines: '1899–1902, dictionary cel: fresh water freezes at 0 and boils at 49',
    xcl: 'cel',
  }),
  pairedQuantity({
    id: 'mol',
    label: '物质的量',
    humanName: '摩尔',
    humanSymbol: 'mol',
    humanAliases: ['mol', '摩尔'],
    xingName: '兴人物质的量',
    xingSymbol: 'mol',
    xingAliases: ['兴人物质的量'],
    factor: mass,
    lines: '1903–1906',
  }),
  pairedQuantity({
    id: 'hpm',
    label: '磁导率',
    humanName: '亨利每米',
    humanSymbol: 'H/m',
    humanAliases: ['hpm', 'H/m', 'h/m', '亨利每米'],
    xingName: '兴人磁导率',
    xingSymbol: 'henry/meter',
    xingAliases: ['兴人磁导率'],
    factor: permeability,
    lines: '1907–1910',
    xcl: 'henry meter_1',
  }),
  pairedQuantity({
    id: 'henry',
    label: '电感',
    humanName: '亨利',
    humanSymbol: 'H',
    humanAliases: ['henry', '亨利'],
    xingName: '兴人电感',
    xingSymbol: 'henry',
    xingAliases: ['兴人电感'],
    factor: multiply(permeability, length),
    lines: '1911–1914, uses this early-return branch',
    xcl: 'henry',
  }),
  pairedQuantity({
    id: 'nm2pkg2',
    label: '引力常数量纲',
    humanName: '牛顿·平方米每平方千克',
    humanSymbol: 'N·m²/kg²',
    humanAliases: ['nm2pkg2', 'N·m²/kg²', 'n·m²/kg²', '牛顿·平方米每平方千克'],
    xingName: '兴人引力常量',
    xingSymbol: 'newton·meter²/kg²',
    xingAliases: ['兴人引力常量'],
    factor: multiply(force, divide(area, power(mass, 2))),
    lines: '1933–1934',
    xcl: 'newton meter2 kg_2',
  }),
  pairedQuantity({
    id: 'jpkg',
    label: '比能',
    humanName: '焦耳每千克',
    humanSymbol: 'J/kg',
    humanAliases: ['jpkg', 'J/kg', 'j/kg', '焦耳每千克'],
    xingName: '兴人比能',
    xingSymbol: 'joul/kg',
    xingAliases: ['兴人比能'],
    factor: divide(energy, mass),
    lines: '1937–1938',
    xcl: 'joul kg_1',
  }),
  pairedQuantity({
    id: 'jpkgcel',
    label: '比热容',
    humanName: '焦耳每千克摄氏度',
    humanSymbol: 'J/(kg·°C)',
    humanAliases: ['jpkgcel', 'J/(kg·°C)', 'j/(kg·°C)', '焦耳每千克摄氏度'],
    xingName: '兴人比热容',
    xingSymbol: 'joul/(kg·cel)',
    xingAliases: ['兴人比热容'],
    factor: divide(energy, multiply(mass, temperature)),
    lines: '1939–1940',
    xcl: 'joul kg_1 cel_1',
  }),
  pairedQuantity({
    id: 'jpcel',
    label: '热容量',
    humanName: '焦耳每摄氏度',
    humanSymbol: 'J/°C',
    humanAliases: ['jpcel', 'J/°C', 'j/°C', '焦耳每摄氏度'],
    xingName: '兴人热容量',
    xingSymbol: 'joul/cel',
    xingAliases: ['兴人热容量'],
    factor: divide(energy, temperature),
    lines: '1941–1942',
    xcl: 'joul cel_1',
  }),
  pairedQuantity({
    id: 'wpm2k4',
    label: '辐射常数量纲',
    humanName: '瓦特每平方米四次方温差',
    humanSymbol: 'W/(m²·K⁴)',
    humanAliases: ['wpm2k4', 'W/(m²·K⁴)', 'w/(m²·k⁴)', '瓦特每平方米四次方温差'],
    xingName: '兴人辐射常量',
    xingSymbol: 'watt/(meter²·cel⁴)',
    xingAliases: ['兴人辐射常量'],
    factor: divide(divide(energy, time), multiply(area, power(temperature, 4))),
    lines: '1943–1944, uses the temperature-difference ratio',
    xcl: 'watt meter_2 cel_4',
  }),
];

export interface UnitLocation {
  quantity: Quantity;
  unit: Unit;
  side: UnitSide;
}
export function findQuantity(id: string): Quantity | undefined {
  return QUANTITIES.find((quantity) => quantity.id === id);
}
export function findUnit(unitId: string): UnitLocation | undefined {
  for (const quantity of QUANTITIES) {
    const human = quantity.human.find((unit) => unit.id === unitId);
    if (human) return { quantity, unit: human, side: 'human' };
    const xing = quantity.xing.find((unit) => unit.id === unitId);
    if (xing) return { quantity, unit: xing, side: 'xing' };
  }
  return undefined;
}
export function sideUnits(quantity: Quantity, side: UnitSide): readonly Unit[] {
  return side === 'human' ? quantity.human : quantity.xing;
}
export function unitLabel(unit: Unit): string {
  return unit.symbol && unit.symbol !== unit.name ? `${unit.name}（${unit.symbol}）` : unit.name;
}
export function baseUnit(quantity: Quantity): Unit {
  const location = sideUnits(quantity, 'human')
    .concat(quantity.xing)
    .find((unit) => unit.id === quantity.baseUnitId);
  if (!location) throw new Error(`量纲 ${quantity.id} 缺少基准单位`);
  return location;
}

/** 把数值从量纲内任意一个单位换算到另一个单位。 */
export function convertBetween(
  value: Rational,
  quantityId: string,
  fromUnitId: string,
  toUnitId: string,
): Rational {
  const quantity = findQuantity(quantityId);
  if (!quantity) throw new Error('没有已核实的该换算类型');
  const from = sideUnits(quantity, 'human')
    .concat(quantity.xing)
    .find((unit) => unit.id === fromUnitId);
  const to = sideUnits(quantity, 'human')
    .concat(quantity.xing)
    .find((unit) => unit.id === toUnitId);
  if (!from || !to) throw new Error('没有已核实的该单位换算比例');
  return divide(multiply(value, from.factor), to.factor);
}

/** 选区里的某个人类单位默认对应的兴人单位。 */
export function defaultXingUnitFor(quantity: Quantity, humanUnitId: string): Unit {
  const targetId = quantity.selectionTargets?.[humanUnitId] ?? quantity.defaultXingId;
  return sideUnits(quantity, 'xing').find((unit) => unit.id === targetId)!;
}
export function defaultHumanUnitFor(quantity: Quantity, xingUnitId: string): Unit {
  const targetId = quantity.humanTargets?.[xingUnitId] ?? quantity.defaultHumanId;
  return sideUnits(quantity, 'human').find((unit) => unit.id === targetId)!;
}
export function defaultHumanUnit(quantity: Quantity): Unit {
  return sideUnits(quantity, 'human').find((unit) => unit.id === quantity.defaultHumanId)!;
}
export function defaultXingUnit(quantity: Quantity): Unit {
  return sideUnits(quantity, 'xing').find((unit) => unit.id === quantity.defaultXingId)!;
}

/** 单字符符号区分大小写（h 小时 / H 亨利），多字符别名忽略大小写。 */
export function normalizeAlias(text: string): string {
  return [...text].length <= 2 ? text : text.toLocaleLowerCase();
}
export function unitMatches(unit: Unit, token: string): boolean {
  const normalized = normalizeAlias(token.trim());
  if (!normalized) return false;
  const candidates = [unit.id, unit.name, unit.symbol, unit.xcl ?? '', ...(unit.aliases ?? [])];
  return candidates.some((candidate) => candidate && normalizeAlias(candidate) === normalized);
}
export function matchUnits(token: string, side: UnitSide): { quantity: Quantity; unit: Unit }[] {
  const matches: { quantity: Quantity; unit: Unit }[] = [];
  for (const quantity of QUANTITIES)
    for (const unit of sideUnits(quantity, side))
      if (unitMatches(unit, token)) matches.push({ quantity, unit });
  return matches;
}

