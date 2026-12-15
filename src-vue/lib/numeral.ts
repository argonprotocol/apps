import * as Vue from 'vue';
import numeralOriginal, { type Numeral } from 'numeral';
import BigNumber from 'bignumber.js';
import { Currency, UnitOfMeasurement } from './Currency';
import { IOtherToken } from './Wallet.ts';

// Extend the Numeral interface to include our custom method
declare module 'numeral' {
  interface Numeral {
    formatCurrency(symbol: string, hideDecimalsAt?: number): string;
    formatPercent(decimalPlaces?: number, flexibleDecimals?: boolean): string;
    formatIfElse(condition: ICondition, ifFormat: string, elseFormat: string): string;
    formatIfElseCapped(condition: ICondition, ifFormat: string, elseFormat: string, max: number): string;
    formatCapped(format: string, max: number): string;
    _value: number;
  }

  interface NumeralJSUtils {
    toFixed(
      value: number,
      maxDecimals: number,
      roundingFunction: (value: number) => number,
      optionals?: number,
    ): string;
  }
}

export type { Numeral } from 'numeral';

type ICondition = boolean | string | ((value: number) => boolean);

const originalToFixed = numeralOriginal._.toFixed.bind(numeralOriginal._);
numeralOriginal._.toFixed = (value, maxDecimals, roundingFunction, optionals = 0) => {
  if (!Number.isFinite(value) || value === 0 || Math.abs(value) >= 1e-6) {
    return originalToFixed(value, maxDecimals, roundingFunction, optionals);
  }

  // Numeral concatenates an exponent onto value.toString(), which produces an
  // invalid expression when the value is already represented as an exponent.
  const minDecimals = maxDecimals - optionals;
  const decimalPlaces = BigNumber(value).decimalPlaces() ?? 0;
  const boundedPrecision = Math.min(Math.max(decimalPlaces, minDecimals), maxDecimals);
  const rounded = roundingFunction(BigNumber(value).shiftedBy(boundedPrecision).toNumber());
  let output = BigNumber(rounded).shiftedBy(-boundedPrecision).toFixed(boundedPrecision);
  if (optionals > maxDecimals - boundedPrecision) {
    output = output.replace(new RegExp(`\\.?0{1,${optionals - (maxDecimals - boundedPrecision)}}$`), '');
  }
  return output;
};

export default function numeral(input?: any): Numeral {
  if (typeof input === 'bigint') {
    input = Number(input);
  }
  return numeralOriginal(input);
}

export function formatBtc(btc: number): string {
  return numeral(btc).format('0,0.00[000000]');
}

numeralOriginal.fn.formatCurrency = function (symbol, hideDecimalsAt = Infinity) {
  if (this._value > 0 && this._value < 0.01) return `<${symbol}0.01`;
  return `${symbol}${this.format(this._value >= hideDecimalsAt ? '0,0' : '0,0.00')}`;
};

// Input is already expressed in percentage points, e.g. 50 means 50%.
numeralOriginal.fn.formatPercent = function (decimalPlaces = 1, flexibleDecimals = false) {
  const minimum = 10 ** -decimalPlaces;
  if (this._value > 0 && this._value < minimum) return `<${minimum.toFixed(decimalPlaces)}%`;
  if (this._value < 0 && this._value > -minimum) return `>-${minimum.toFixed(decimalPlaces)}%`;

  let format = '0,0';
  if (decimalPlaces > 0) {
    format = flexibleDecimals ? `0,0.[${'0'.repeat(decimalPlaces)}]` : `0,0.${'0'.repeat(decimalPlaces)}`;
  }
  return `${this.format(format)}%`;
};

numeralOriginal.fn.formatIfElse = function (condition, ifFormat, elseFormat) {
  const format = chooseIfElseFormat(condition, ifFormat, elseFormat, this._value);
  return this.format(format);
};

numeralOriginal.fn.formatCapped = function (format, max) {
  if (this._value > max) {
    const formatted = numeralOriginal(max).format(format);
    if (format.includes('%')) return formatted.replace('%', '+%');
    return `${formatted}+`;
  }

  return this.format(format);
};

numeralOriginal.fn.formatIfElseCapped = function (condition, ifFormat, elseFormat, max) {
  const format = chooseIfElseFormat(condition, ifFormat, elseFormat, this._value);

  return this.formatCapped(format, max);
};

export function createNumeralHelpers(currency: Currency | Vue.Reactive<Currency>) {
  return {
    microgonToMoneyNm(microgons: bigint): Numeral {
      return numeral(currency.convertMicrogonTo(microgons, currency.key));
    },
    microgonToArgonNm(microgons: bigint): Numeral {
      return numeral(currency.convertMicrogonTo(microgons, UnitOfMeasurement.ARGN));
    },
    microgonToBtcNm(microgons: bigint): Numeral {
      return numeral(currency.convertMicrogonTo(microgons, UnitOfMeasurement.BTC));
    },
    microgonToNm(microgons: bigint, toUnit: UnitOfMeasurement): Numeral {
      return numeral(currency.convertMicrogonTo(microgons, toUnit));
    },

    micronotToMoneyNm(this: void, micronots: bigint): Numeral {
      return numeral(currency.convertMicronotTo(micronots, currency.key));
    },
    micronotToArgonNm(this: void, micronots: bigint): Numeral {
      return numeral(currency.convertMicronotTo(micronots, UnitOfMeasurement.ARGN));
    },
    micronotToArgonotNm(this: void, micronots: bigint): Numeral {
      return numeral(currency.convertMicronotTo(micronots, UnitOfMeasurement.ARGNOT));
    },
    micronotToNm(this: void, micronots: bigint, toUnit: UnitOfMeasurement): Numeral {
      return numeral(currency.convertMicronotTo(micronots, toUnit));
    },

    weiToEthNm(this: void, wei: bigint): Numeral {
      let eth = currency.convertWeiToEth(wei);
      if (eth > 0 && eth < 0.000001) {
        eth = 0.000001;
      }
      return numeral(eth);
    },
    weiToMoneyNm(this: void, wei: bigint): Numeral {
      let eth = currency.convertWeiToEth(wei);
      if (eth > 0 && eth < 0.000001) {
        eth = 0.000001;
      }
      const microgons = currency.convertEthToMicrogon(eth);
      return numeral(currency.convertMicrogonTo(microgons, currency.key));
    },

    satToMoneyNm(this: void, sats: bigint): Numeral {
      const btc = currency.convertSatToBtc(sats);
      const microgons = currency.convertBtcToMicrogon(btc);
      return numeral(currency.convertMicrogonTo(microgons, currency.key));
    },
    satToBtcNm(this: void, sats: bigint): Numeral {
      let btc = currency.convertSatToBtc(sats);
      if (btc > 0 && btc < 0.000001) {
        btc = 0.000001;
      }
      return numeral(btc);
    },
    satToNm(this: void, sats: bigint, toUnit: UnitOfMeasurement): Numeral {
      const btc = currency.convertSatToBtc(sats);
      const microgons = currency.convertBtcToMicrogon(btc);
      return numeral(currency.convertMicrogonTo(microgons, toUnit));
    },

    otherTokenNm(this: void, token: IOtherToken): Numeral {
      const tokens = currency.convertOtherToFinalToken(token);
      return numeral(tokens);
    },
    otherTokenToMoneyNm(this: void, token: IOtherToken): Numeral {
      const microgons = currency.convertOtherToMicrogon(token);
      return numeral(currency.convertMicrogonTo(microgons, currency.key));
    },
  };
}

function chooseIfElseFormat(condition: ICondition, ifFormat: string, elseFormat: string, value: number) {
  if (typeof condition === 'boolean') {
    return condition ? ifFormat : elseFormat;
  }

  if (typeof condition === 'function') {
    return condition(value) ? ifFormat : elseFormat;
  }

  // Parse the condition string, e.g., ">= 1000" or "1000" (defaults to ==)
  const match = condition.match(/((>=|<=|>|<|==|!=)\s*)?([\d,_]+(\.\d+)?)/);
  if (!match) throw new Error('Invalid condition');

  const [, , operator = '==', threshold] = match;
  const thresholdNum = parseFloat(threshold.replace(/[,]/g, '').replace(/_/g, ''));

  let conditionMet = false;
  switch (operator) {
    case '>=':
      conditionMet = value >= thresholdNum;
      break;
    case '<=':
      conditionMet = value <= thresholdNum;
      break;
    case '>':
      conditionMet = value > thresholdNum;
      break;
    case '<':
      conditionMet = value < thresholdNum;
      break;
    case '==':
      conditionMet = value == thresholdNum;
      break;
    case '!=':
      conditionMet = value != thresholdNum;
      break;
  }
  return conditionMet ? ifFormat : elseFormat;
}
