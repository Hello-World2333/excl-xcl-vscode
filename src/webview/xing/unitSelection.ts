import { formatNumeralDsl, parseNumeralDsl, type NumeralDsl } from './numeralDsl';
import {
  convertBetween,
  defaultHumanUnitFor,
  defaultXingUnitFor,
  formatNumeral,
  matchUnits,
  parseNumeral,
  type FormattedNumeral,
  type NumeralBase,
  type Quantity,
  type Rational,
  type Unit,
  type UnitDirection,
} from './units';

/**
 * 快捷换算的唯一解析入口：工具栏换算按钮、换算弹窗与编辑器快捷键共用同一结果。
 * 人类数字 → 七进制 XCL；XCL 数字（可带单位）→ 十进制人类数字。
 */
export interface SelectionConversion {
  direction: UnitDirection;
  quantity?: Quantity;
  fromUnit?: Unit;
  toUnit?: Unit;
  input: { number: string; base: NumeralBase };
  result: FormattedNumeral;
  xcl?: string;
  dsl?: NumeralDsl;
}

const DECIMAL_SELECTION =
  /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:\(\d+\))?)(?:\s+(.+))?$/u;

function splitXclSelection(
  text: string,
): { value: Rational; unitToken?: string; number: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const whole = parseNumeralDsl(trimmed);
  if (whole) return { value: whole, number: trimmed };
  const boundary = trimmed.lastIndexOf(' ');
  if (boundary < 0) return null;
  const prefix = trimmed.slice(0, boundary).trim();
  const unitToken = trimmed.slice(boundary + 1);
  if (!prefix || !unitToken) return null;
  const value = parseNumeralDsl(prefix);
  return value ? { value, unitToken, number: prefix } : null;
}

function humanToXingConversion(
  value: Rational,
  quantity: Quantity,
  fromUnit: Unit,
  toUnit: Unit,
  input: SelectionConversion['input'],
  maxDigits: number,
): SelectionConversion {
  const converted = convertBetween(value, quantity.id, fromUnit.id, toUnit.id);
  const dsl = formatNumeralDsl(converted, maxDigits);
  const xcl = [dsl.text, toUnit.xcl].filter(Boolean).join(' ');
  return {
    direction: 'human-to-xing',
    quantity,
    fromUnit,
    toUnit,
    input,
    result: formatNumeral(converted, 7, maxDigits),
    xcl,
    dsl,
  };
}

function xingToHumanConversion(
  value: Rational,
  quantity: Quantity,
  fromUnit: Unit,
  toUnit: Unit,
  input: SelectionConversion['input'],
  maxDigits: number,
): SelectionConversion {
  const converted = convertBetween(value, quantity.id, fromUnit.id, toUnit.id);
  return {
    direction: 'xing-to-human',
    quantity,
    fromUnit,
    toUnit,
    input,
    result: formatNumeral(converted, 10, maxDigits),
  };
}

function baseHumanToXing(value: Rational, number: string, maxDigits: number): SelectionConversion {
  const dsl = formatNumeralDsl(value, maxDigits);
  return {
    direction: 'human-to-xing',
    input: { number, base: 10 },
    result: formatNumeral(value, 7, maxDigits),
    xcl: dsl.text,
    dsl,
  };
}

function baseXingToHuman(value: Rational, number: string, maxDigits: number): SelectionConversion {
  return {
    direction: 'xing-to-human',
    input: { number, base: 7 },
    result: formatNumeral(value, 10, maxDigits),
  };
}

export function selectionConversions(text: string, maxDigits = 160): SelectionConversion[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const conversions: SelectionConversion[] = [];

  // 1) XCL numeral (optionally followed by a unit token).
  const xcl = splitXclSelection(trimmed);
  if (xcl) {
    const input = { number: xcl.number, base: 7 as const };
    if (!xcl.unitToken) {
      conversions.push(baseXingToHuman(xcl.value, xcl.number, maxDigits));
    } else if (
      // 单个 0–6 数字同时是合法十进制数；带人类单位时归十进制路径，避免 `1 m` 同时被当成 XCL。
      !(/^[0-6]$/u.test(xcl.number) && matchUnits(xcl.unitToken, 'human').length > 0)
    ) {
      const xingMatches = matchUnits(xcl.unitToken, 'xing');
      for (const { quantity, unit } of xingMatches) {
        conversions.push(
          xingToHumanConversion(
            xcl.value,
            quantity,
            unit,
            defaultHumanUnitFor(quantity, unit.id),
            input,
            maxDigits,
          ),
        );
      }
      if (!xingMatches.length) {
        const humanMatches = matchUnits(xcl.unitToken, 'human');
        for (const { quantity, unit } of humanMatches) {
          // `2e1 米`: 把 XCL 数值当作该量纲的兴人单位值，读成指定的人类单位。
          conversions.push(
            xingToHumanConversion(
              xcl.value,
              quantity,
              defaultXingUnitFor(quantity, unit.id),
              unit,
              input,
              maxDigits,
            ),
          );
        }
      }
    }
  }

  // 2) Human decimal numeral (optionally followed by a unit token).
  const decimal = DECIMAL_SELECTION.exec(trimmed);
  if (decimal) {
    const [, number, rawUnitToken] = decimal;
    const unitToken = rawUnitToken?.trim();
    let value: Rational | null = null;
    try {
      value = parseNumeral(number, 10);
    } catch {
      value = null;
    }
    if (value) {
      const input = { number, base: 10 as const };
      if (!unitToken) {
        conversions.push(baseHumanToXing(value, number, maxDigits));
        try {
          conversions.push(baseXingToHuman(parseNumeral(number, 7), number, maxDigits));
        } catch {
          // Not valid base-7 digits; only the decimal reading applies.
        }
      } else {
        const humanMatches = matchUnits(unitToken, 'human');
        if (humanMatches.length) {
          for (const { quantity, unit } of humanMatches) {
            conversions.push(
              humanToXingConversion(
                value,
                quantity,
                unit,
                defaultXingUnitFor(quantity, unit.id),
                input,
                maxDigits,
              ),
            );
          }
        } else {
          const xingMatches = matchUnits(unitToken, 'xing');
          let base7: Rational | null = null;
          try {
            base7 = parseNumeral(number, 7);
          } catch {
            base7 = null;
          }
          if (base7) {
            for (const { quantity, unit } of xingMatches) {
              conversions.push(
                xingToHumanConversion(
                  base7,
                  quantity,
                  unit,
                  defaultHumanUnitFor(quantity, unit.id),
                  { number, base: 7 },
                  maxDigits,
                ),
              );
            }
          }
        }
      }
    }
  }

  const seen = new Set<string>();
  return conversions.filter((entry) => {
    const key = [
      entry.direction,
      entry.quantity?.id ?? '',
      entry.fromUnit?.id ?? '',
      entry.toUnit?.id ?? '',
      entry.input.base,
      entry.input.number,
      entry.result.text,
    ].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function outputBase(direction: UnitDirection): NumeralBase {
  return direction === 'human-to-xing' ? 7 : 10;
}

export function selectionHref(entry: SelectionConversion): string {
  const params = new URLSearchParams({
    value: entry.input.number,
    inputBase: String(entry.input.base),
    outputBase: String(outputBase(entry.direction)),
    direction: entry.direction,
  });
  if (entry.quantity && entry.fromUnit && entry.toUnit) {
    params.set('quantity', entry.quantity.id);
    params.set('from', entry.fromUnit.id);
    params.set('to', entry.toUnit.id);
  }
  return `#/units?${params.toString()}`;
}
