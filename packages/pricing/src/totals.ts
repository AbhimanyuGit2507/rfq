import { FreightConfig, PricedLine, PricedQuote } from '@cd/contracts';
import { dec, roundHalfUp } from './decimal.js';

export interface LineCalcResult {
  extendedPrice: string;
  margin: string | null;
}

export function computeLine(
  sellQtyStr: string,
  unitPriceStr: string,
  unitCostStr: string | null,
): LineCalcResult {
  const qty = dec(sellQtyStr);
  const price = dec(unitPriceStr);
  const extended = roundHalfUp(qty.mul(price), 2);

  if (unitCostStr === null || price.lte(0)) {
    return { extendedPrice: extended, margin: null };
  }

  const cost = dec(unitCostStr);
  const margin = price.minus(cost).div(price);
  return {
    extendedPrice: extended,
    margin: roundHalfUp(margin, 6),
  };
}

export function computeTotals(
  lines: PricedLine[],
  freight: FreightConfig | null,
): PricedQuote {
  const nonFreight = lines.filter((l) => !l.isFreight);
  let subtotal = dec(0);
  let totalCostWeighted = dec(0);
  let totalRevWeighted = dec(0);
  let hasCostLine = false;

  for (const line of nonFreight) {
    subtotal = subtotal.plus(dec(line.extendedPrice));
    if (line.unitCost !== null) {
      const qty = dec(line.qty);
      const price = dec(line.unitPrice);
      const cost = dec(line.unitCost);
      if (price.gt(0) && qty.gt(0)) {
        hasCostLine = true;
        totalRevWeighted = totalRevWeighted.plus(price.mul(qty));
        totalCostWeighted = totalCostWeighted.plus(price.minus(cost).mul(qty));
      }
    }
  }

  let freightAmountDec = dec(0);
  if (freight) {
    if (freight.mode === 'flat') {
      freightAmountDec = dec(freight.value);
    } else {
      freightAmountDec = subtotal.mul(dec(freight.value)).div(100);
    }
  }

  const subtotalStr = roundHalfUp(subtotal, 2);
  const freightStr = roundHalfUp(freightAmountDec, 2);
  const totalStr = roundHalfUp(dec(subtotalStr).plus(dec(freightStr)), 2);

  let blendedMargin: string | null = null;
  if (hasCostLine && totalRevWeighted.gt(0)) {
    blendedMargin = roundHalfUp(totalCostWeighted.div(totalRevWeighted), 6);
  }

  return {
    lines,
    subtotal: subtotalStr,
    freightAmount: freightStr,
    total: totalStr,
    blendedMargin,
  };
}

