import {
  ItemPricingData,
  RuleException,
  UomConversion,
  unitCode,
} from '@cd/contracts';
import { Decimal, dec } from './decimal.js';

export interface ConvertUnitsResult {
  requestedQty: string;
  requestedUom: string | null;
  sellQty: string;
  sellUom: string;
  conversionFactor: string;
  baseQty: string;
  deliveredBaseQty: string;
  converted: boolean;
  roundedUp: boolean;
  exceptions: RuleException[];
}

const AMBIGUOUS_UOMS = new Set(['M', 'C']);

function buildFactorMap(item: ItemPricingData): Map<string, UomConversion> {
  const map = new Map<string, UomConversion>();
  for (const conv of item.conversions) {
    map.set(conv.uom.toUpperCase(), { ...conv, uom: conv.uom.toUpperCase() });
  }
  const baseUpper = item.baseUom.toUpperCase();
  if (!map.has(baseUpper)) {
    map.set(baseUpper, { uom: baseUpper, factor: '1', sellable: true });
  }
  return map;
}

/** The item's own unit that a name means: the one written the same, else the one of the same kind, as EACH and EA. */
function ownUnit(units: Iterable<string>, name: string): string | undefined {
  const upper = name.trim().toUpperCase();
  const all = [...units].map((u) => u.toUpperCase());
  const code = unitCode(name);
  return all.find((u) => u === upper) ?? (code ? all.find((u) => unitCode(u) === code) : undefined);
}

/** "hundred" or "thousand" when a price for this unit is for that many pieces. */
export function perMany(uom: string): 'hundred' | 'thousand' | null {
  const code = unitCode(uom);
  return code === 'C' ? 'hundred' : code === 'M' ? 'thousand' : null;
}

/** What the buyer's word for a unit means for this item: the item's own unit of that name, else the usual one. */
export function requestedUnit(item: ItemPricingData, raw: string, uomSynonyms: Record<string, string>): string {
  const word = raw.trim();
  const own = [...buildFactorMap(item).keys()];
  const usual = uomSynonyms[word.toLowerCase()];
  return (ownUnit(own, word) ?? (usual && ownUnit(own, usual)) ?? usual ?? unitCode(word) ?? word).toUpperCase();
}

export function convertUnits(
  item: ItemPricingData,
  requestedQtyStr: string,
  requestedUomRaw: string | null,
  uomSynonyms: Record<string, string> = {},
  lineMeta: { lineId?: string; lineNo?: number } = {},
): ConvertUnitsResult {
  const reqQty = dec(requestedQtyStr);
  const exceptions: RuleException[] = [];
  const baseUpper = item.baseUom.toUpperCase();
  const factorMap = buildFactorMap(item);

  if (requestedUomRaw === null || requestedUomRaw.trim() === '') {
    // "500" of something sold by the hundred is 500 pieces to most people, and 50,000 to the price list.
    const many = perMany(baseUpper);
    if (many) {
      return {
        requestedQty: reqQty.toFixed(),
        requestedUom: null,
        sellQty: reqQty.toFixed(),
        sellUom: baseUpper,
        conversionFactor: '1.000000',
        baseQty: reqQty.toFixed(4),
        deliveredBaseQty: reqQty.toFixed(4),
        converted: false,
        roundedUp: false,
        exceptions: [
          {
            code: 'UOM_AMBIGUOUS',
            severity: 'critical',
            lineId: lineMeta.lineId,
            lineNo: lineMeta.lineNo,
            message: `No unit given, and ${item.sku ?? 'this item'} is priced per ${many}. Is it ${reqQty.toFixed()} pieces, or ${reqQty.toFixed()} ${baseUpper}?`,
            data: { requestedUom: null, assumedUom: baseUpper },
          },
        ],
      };
    }
    const baseEntry = factorMap.get(baseUpper)!;
    const baseFactor = dec(baseEntry.factor);
    const baseQty = reqQty.mul(baseFactor);
    exceptions.push({
      code: 'UOM_ASSUMED',
      severity: 'warning',
      lineId: lineMeta.lineId,
      lineNo: lineMeta.lineNo,
      message: `No unit specified; assumed item base unit ${baseUpper}`,
      data: { assumedUom: baseUpper },
    });
    return {
      requestedQty: reqQty.toFixed(),
      requestedUom: null,
      sellQty: reqQty.toFixed(),
      sellUom: baseUpper,
      conversionFactor: baseFactor.toFixed(6),
      baseQty: baseQty.toFixed(4),
      deliveredBaseQty: baseQty.toFixed(4),
      converted: false,
      roundedUp: false,
      exceptions,
    };
  }

  const trimmedUpper = requestedUomRaw.trim().toUpperCase();
  const mappedUpper = requestedUnit(item, requestedUomRaw, uomSynonyms);

  // Ambiguous codes M and C resolve ONLY against the item's own unit set (§15.2)
  if (AMBIGUOUS_UOMS.has(trimmedUpper) && !factorMap.has(mappedUpper)) {
    exceptions.push({
      code: 'UOM_AMBIGUOUS',
      severity: 'critical',
      lineId: lineMeta.lineId,
      lineNo: lineMeta.lineNo,
      message: `Unit "${requestedUomRaw}" is ambiguous for SKU ${item.sku ?? item.catalogItemId}`,
      data: { requestedUom: requestedUomRaw },
    });
    return {
      requestedQty: reqQty.toFixed(),
      requestedUom: requestedUomRaw,
      sellQty: reqQty.toFixed(),
      sellUom: requestedUomRaw,
      conversionFactor: '1.000000',
      baseQty: reqQty.toFixed(4),
      deliveredBaseQty: reqQty.toFixed(4),
      converted: false,
      roundedUp: false,
      exceptions,
    };
  }

  const reqEntry = factorMap.get(mappedUpper);
  if (!reqEntry) {
    exceptions.push({
      code: 'UOM_UNKNOWN',
      severity: 'critical',
      lineId: lineMeta.lineId,
      lineNo: lineMeta.lineNo,
      message: `Unknown unit "${requestedUomRaw}" for SKU ${item.sku ?? item.catalogItemId}. It is sold by ${[...factorMap.keys()].slice(0, 6).join(', ')}`,
      data: { requestedUom: requestedUomRaw },
    });
    return {
      requestedQty: reqQty.toFixed(),
      requestedUom: requestedUomRaw,
      sellQty: reqQty.toFixed(),
      sellUom: requestedUomRaw,
      conversionFactor: '1.000000',
      baseQty: reqQty.toFixed(4),
      deliveredBaseQty: reqQty.toFixed(4),
      converted: false,
      roundedUp: false,
      exceptions,
    };
  }

  const reqFactor = dec(reqEntry.factor);
  const reqBaseQty = reqQty.mul(reqFactor);

  if (reqEntry.sellable) {
    return {
      requestedQty: reqQty.toFixed(),
      requestedUom: mappedUpper,
      sellQty: reqQty.toFixed(),
      sellUom: mappedUpper,
      conversionFactor: reqFactor.toFixed(6),
      baseQty: reqBaseQty.toFixed(4),
      deliveredBaseQty: reqBaseQty.toFixed(4),
      converted: false,
      roundedUp: false,
      exceptions,
    };
  }

  const sellableUnits = Array.from(factorMap.values())
    .filter((c) => c.sellable)
    .sort((a, b) => dec(a.factor).cmp(dec(b.factor)));

  /* istanbul ignore next -- guarded by catalog import validation (§13.5) */
  if (sellableUnits.length === 0) {
    exceptions.push({
      code: 'UOM_UNKNOWN',
      severity: 'critical',
      lineId: lineMeta.lineId,
      lineNo: lineMeta.lineNo,
      message: `Item ${item.sku ?? item.catalogItemId} has no sellable unit configured`,
    });
    return {
      requestedQty: reqQty.toFixed(),
      requestedUom: mappedUpper,
      sellQty: reqQty.toFixed(),
      sellUom: mappedUpper,
      conversionFactor: reqFactor.toFixed(6),
      baseQty: reqBaseQty.toFixed(4),
      deliveredBaseQty: reqBaseQty.toFixed(4),
      converted: false,
      roundedUp: false,
      exceptions,
    };
  }

  const exactFit = sellableUnits.find((u) => reqBaseQty.mod(dec(u.factor)).isZero());
  if (exactFit) {
    const chosenFactor = dec(exactFit.factor);
    const sellQty = reqBaseQty.div(chosenFactor);
    const deliveredBaseQty = sellQty.mul(chosenFactor);
    exceptions.push({
      code: 'UOM_CONVERSION_APPLIED',
      severity: 'info',
      lineId: lineMeta.lineId,
      lineNo: lineMeta.lineNo,
      message: `Converted ${reqQty.toFixed()} ${mappedUpper} to ${sellQty.toFixed()} ${exactFit.uom} (${chosenFactor.toFixed()} ${baseUpper} per ${exactFit.uom})`,
      data: {
        fromQty: reqQty.toFixed(),
        fromUom: mappedUpper,
        toQty: sellQty.toFixed(),
        toUom: exactFit.uom,
        factor: chosenFactor.toFixed(),
      },
    });
    return {
      requestedQty: reqQty.toFixed(),
      requestedUom: mappedUpper,
      sellQty: sellQty.toFixed(),
      sellUom: exactFit.uom,
      conversionFactor: chosenFactor.toFixed(6),
      baseQty: deliveredBaseQty.toFixed(4),
      deliveredBaseQty: deliveredBaseQty.toFixed(4),
      converted: true,
      roundedUp: false,
      exceptions,
    };
  }

  const smallestSellable = sellableUnits[0]!;
  const chosenFactor = dec(smallestSellable.factor);
  const sellQty = reqBaseQty.div(chosenFactor).ceil();
  const deliveredBaseQty = sellQty.mul(chosenFactor);

  exceptions.push({
    code: 'BROKEN_PACK_WARNING',
    severity: 'warning',
    lineId: lineMeta.lineId,
    lineNo: lineMeta.lineNo,
    message: `Rounded ${reqBaseQty.toFixed()} ${baseUpper} up to ${sellQty.toFixed()} ${smallestSellable.uom} (${deliveredBaseQty.toFixed()} ${baseUpper})`,
    data: {
      requested: reqBaseQty.toFixed(),
      delivered: deliveredBaseQty.toFixed(),
      toQty: sellQty.toFixed(),
      toUom: smallestSellable.uom,
    },
  });

  return {
    requestedQty: reqQty.toFixed(),
    requestedUom: mappedUpper,
    sellQty: sellQty.toFixed(),
    sellUom: smallestSellable.uom,
    conversionFactor: chosenFactor.toFixed(6),
    baseQty: deliveredBaseQty.toFixed(4),
    deliveredBaseQty: deliveredBaseQty.toFixed(4),
    converted: true,
    roundedUp: true,
    exceptions,
  };
}

export function getUomFactor(item: ItemPricingData, uom: string): InstanceType<typeof Decimal> | null {
  const base = item.baseUom.toUpperCase();
  const own = ownUnit([base, ...item.conversions.map((c) => c.uom)], uom);
  if (!own) return null;
  return own === base ? dec(1) : dec(item.conversions.find((c) => c.uom.toUpperCase() === own)!.factor);
}
