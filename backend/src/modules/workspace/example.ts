import type { TenantTx } from '../tenancy/tenancy.service.js';
import { SET_ASIDE } from '../understanding/final-error.js';

/** Everything made up carries this in place of an ERP number, so it can be told apart and taken away again. */
export const SAMPLE = 'sample:';

interface Example {
  /** SKU, name, unit, list price, cost. */
  items: Array<[string, string, string, string, string]>;
  /** The last line fits nothing exactly, so there is one question to answer. */
  request: string[];
}

const EXAMPLES: Record<string, Example> = {
  general: {
    items: [
      ['SAMPLE-GLV-NTR-L', 'Nitrile Gloves 5 Mil Powder Free Blue Large 100/Box', 'BX', '11.90', '7.40'],
      ['SAMPLE-GLV-NTR-XL', 'Nitrile Gloves 5 Mil Powder Free Blue X-Large 100/Box', 'BX', '11.90', '7.40'],
      ['SAMPLE-LNR-55-BLK', 'Trash Liner 55 Gallon 1.5 Mil Black 100/Case', 'CS', '38.50', '24.10'],
      ['SAMPLE-LNR-33-BLK', 'Trash Liner 33 Gallon 1.2 Mil Black 150/Case', 'CS', '31.20', '19.60'],
      ['SAMPLE-TAPE-2-110', 'Packing Tape 2 in x 110 yd Clear', 'RL', '2.95', '1.70'],
      ['SAMPLE-FLT-20-25-1', 'Air Filter 20 x 25 x 1 MERV 8 Pleated', 'EA', '4.80', '2.90'],
      ['SAMPLE-LED-A19-60', 'LED Bulb A19 60 Watt Equivalent Warm White', 'EA', '2.40', '1.30'],
    ],
    request: ['10 boxes nitrile gloves 5 mil powder free blue large 100/box', '24 rolls packing tape 2 in x 110 yd clear', '12 ea air filter 20 x 25 x 1 MERV 8 pleated', '5 cases trash liner 40 gallon 1.5 mil black 100/case'],
  },
  fasteners: {
    items: [
      ['SAMPLE-HCS-38-150-G8', 'Hex Cap Screw 3/8-16 x 1-1/2 Grade 8 Zinc', 'EA', '0.41', '0.26'],
      ['SAMPLE-HCS-38-200-G8', 'Hex Cap Screw 3/8-16 x 2 Grade 8 Zinc', 'EA', '0.52', '0.33'],
      ['SAMPLE-HCS-12-200-304', 'Hex Cap Screw 1/2-13 x 2 304 Stainless', 'EA', '0.88', '0.55'],
      ['SAMPLE-FW-38-Z', 'Flat Washer 3/8 Zinc', 'EA', '0.04', '0.02'],
      ['SAMPLE-LN-38-16-NY', 'Nylon Insert Lock Nut 3/8-16 Zinc', 'EA', '0.08', '0.05'],
      ['SAMPLE-SHCS-M8-30', 'Socket Head Cap Screw M8-1.25 x 30 Class 12.9', 'EA', '0.36', '0.22'],
      ['SAMPLE-SHCS-M8-40', 'Socket Head Cap Screw M8-1.25 x 40 Class 12.9', 'EA', '0.43', '0.27'],
    ],
    request: ['200 ea 3/8-16 x 1-1/2 hex cap screw grade 8 zinc', '50 ea 1/2-13 x 2 hex cap screw 304 stainless', '200 ea 3/8-16 nylon insert lock nut zinc', '100 ea M8-1.25 x 35 socket head cap screw class 12.9'],
  },
  pvf: {
    items: [
      ['SAMPLE-ELL90-2-SCH40-CS', '2 in 90 Degree Elbow Long Radius Butt Weld Sch 40 Carbon Steel A234 WPB', 'EA', '9.80', '6.10'],
      ['SAMPLE-TEE-2-SCH40-CS', '2 in Tee Butt Weld Sch 40 Carbon Steel A234 WPB', 'EA', '18.40', '11.60'],
      ['SAMPLE-WNF-2-150-CS', '2 in Weld Neck Flange Class 150 Raised Face Sch 40 Carbon Steel A105', 'EA', '21.50', '13.90'],
      ['SAMPLE-BV-1-600-SS', '1 in Ball Valve 600 WOG Threaded 316 Stainless Steel Full Port', 'EA', '34.00', '21.70'],
      ['SAMPLE-GV-2-150-CS', '2 in Gate Valve Class 150 Flanged Carbon Steel', 'EA', '212.00', '148.00'],
    ],
    request: ['12 ea 2 in 90 degree elbow long radius butt weld sch 40 carbon steel A234 WPB', '4 ea 2 in tee butt weld sch 40 carbon steel A234 WPB', '8 ea 2 in weld neck flange class 150 raised face sch 40 carbon steel', '3 ea 1-1/2 in ball valve 600 WOG threaded 316 stainless steel full port'],
  },
  electrical: {
    items: [
      ['SAMPLE-THHN-12-BLK', 'THHN Wire 12 AWG Stranded Copper Black 600V', 'FT', '0.22', '0.14'],
      ['SAMPLE-THHN-10-BLK', 'THHN Wire 10 AWG Stranded Copper Black 600V', 'FT', '0.34', '0.22'],
      ['SAMPLE-EMT-34', '3/4 in EMT Conduit 10 ft', 'EA', '8.90', '5.60'],
      ['SAMPLE-BRK-20-1P', 'Circuit Breaker 20 Amp 1 Pole 120V Plug In', 'EA', '7.20', '4.50'],
      ['SAMPLE-BRK-30-2P', 'Circuit Breaker 30 Amp 2 Pole 240V Plug In', 'EA', '16.80', '10.70'],
    ],
    request: ['500 ft THHN wire 12 AWG stranded copper black 600V', '40 ea 3/4 in EMT conduit 10 ft', '6 ea circuit breaker 20 amp 1 pole 120V plug in', '2 ea circuit breaker 50 amp 2 pole 240V plug in'],
  },
};

const quoted = (s: string) => `"${s.replaceAll('"', '""')}"`;

export function exampleFor(pack: string, reference: string) {
  const { items, request } = EXAMPLES[pack] ?? EXAMPLES.general!;
  return {
    csv: [
      'erp_item_id,sku,name,base_uom,list_price,standard_cost',
      ...items.map(([sku, name, uom, price, cost]) => [SAMPLE + sku, sku, quoted(name), uom, price, cost].join(',')),
    ].join('\n'),
    subject: `Example: request for a quote ${reference}`,
    body: [`Hello, please quote the following. It is for our maintenance shutdown ${reference}.`, '', ...request, '', 'Thank you,', 'Pat Rivera', 'Sample Customer'].join('\n'),
  };
}

export interface Onboarding {
  skipped?: string[];
  /** The upload the example was made with. Null once it was removed. */
  example?: string | null;
  remindersOff?: boolean;
  remindersSent?: number;
  remindedAt?: string;
}

export async function onboardingOf(tx: TenantTx): Promise<Onboarding> {
  return ((await tx.tenantSettings.findFirst({ select: { onboarding: true } }))?.onboarding ?? {}) as Onboarding;
}

/** Changes only what is given, so two people at once do not undo each other. */
export async function saveOnboarding(tx: TenantTx, change: Onboarding): Promise<void> {
  await tx.$executeRaw`UPDATE public.tenant_settings SET onboarding = onboarding || ${JSON.stringify(change)}::jsonb, updated_at = now()`;
}

/** Begins the upload id of every example, so its request is not taken for one of theirs. */
export const EXAMPLE = 'example-';
export const IS_EXAMPLE = { message: { external_message_id: { startsWith: `upload:${EXAMPLE}` } } };

/** A real buyer must never be offered a made-up item, so this also runs as soon as the first real items are in. */
export async function removeExample(tx: TenantTx): Promise<void> {
  if (!(await onboardingOf(tx)).example) return;
  const updated_at = new Date();
  await tx.catalogItem.updateMany({ where: { erp_item_id: { startsWith: SAMPLE } }, data: { is_active: false, updated_at } });
  await tx.customer.updateMany({ where: { erp_customer_id: { startsWith: SAMPLE } }, data: { is_active: false, updated_at } });
  await tx.rfq.updateMany({ where: IS_EXAMPLE, data: { status: 'closed', failure_code: SET_ASIDE } });
  await saveOnboarding(tx, { example: null });
}
