export interface RegionPack {
  id: 'us' | 'ca' | 'uk';
  currency: 'USD' | 'CAD' | 'GBP';
  taxNote: string;
  metricFirst: boolean;
  dateFormat: 'MM/DD/YYYY' | 'YYYY-MM-DD' | 'DD/MM/YYYY';
}

export const REGION_PACKS: Record<'us' | 'ca' | 'uk', RegionPack> = {
  us: {
    id: 'us',
    currency: 'USD',
    taxNote: 'Tax not included',
    metricFirst: false,
    dateFormat: 'MM/DD/YYYY',
  },
  ca: {
    id: 'ca',
    currency: 'CAD',
    taxNote: 'GST/HST/PST not included',
    metricFirst: true,
    dateFormat: 'YYYY-MM-DD',
  },
  uk: {
    id: 'uk',
    currency: 'GBP',
    taxNote: 'VAT excluded',
    metricFirst: true,
    dateFormat: 'DD/MM/YYYY',
  },
};

export function getRegionPack(id: string | undefined | null): RegionPack {
  if (id === 'ca' || id === 'uk') return REGION_PACKS[id];
  return REGION_PACKS.us;
}

