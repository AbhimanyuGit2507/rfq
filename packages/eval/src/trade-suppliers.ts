import { numbers } from './dummy-distributor.js';

/**
 * A made-up pipe supplier and a made-up electrical supplier, with lines whose right answers are known. Names are
 * abbreviated the way item lists abbreviate them, lines the way buyers do, and never both the same way on purpose.
 * Nothing in it is from a real company, and it says nothing about how untidy a real company's records are.
 */
export interface SupplierItem {
  sku: string;
  name: string;
  unit: 'EA' | 'FT';
  listPrice: string;
}

export interface SupplierLine {
  text: string;
  qty: number;
  /** Null when the line leaves something open, or names something that is not carried. */
  sku: string | null;
  kind: 'clear' | 'open' | 'not carried';
}

export interface TradeSupplier {
  items: SupplierItem[];
  lines: SupplierLine[];
}

interface Draft {
  sku: string;
  names: string[];
  asks: string[];
  open: string[];
  price: number;
  unit?: 'FT';
}

const SIZES = [['050', '1/2', 0.5], ['075', '3/4', 0.75], ['100', '1', 1], ['125', '1-1/4', 1.25], ['150', '1-1/2', 1.5], ['200', '2', 2], ['300', '3', 3], ['400', '4', 4], ['600', '6', 6]] as const;

/** "1/2 tee" is a size. "2 tees" can be two of them, so a clear line gives a whole number its mark. */
const bare = (size: string) => (/^\d+$/.test(size) ? `${size}"` : size);

function pipeDrafts(): Draft[] {
  const out: Draft[] = [];
  const small = SIZES.filter((s) => s[2] <= 2);
  const large = SIZES.filter((s) => s[2] >= 2);

  for (const [d, size, dia] of small) {
    for (const [f, finish, abbr, said] of [['BLK', 'Black', 'BLK', 'black'], ['GAL', 'Galvanized', 'GALV', 'galv']] as const) {
      for (const [c, cls] of [['150', '150'], ['300', '300']] as const) {
        for (const [p, full, short, buyer] of [
          ['EL90', '90 Degree Elbow', 'ELL 90', '90 ell'], ['EL45', '45 Degree Elbow', 'ELL 45', '45 elbow'], ['TEE', 'Tee', 'TEE', 'tee'],
          ['CPL', 'Coupling', 'CPLG', 'coupling'], ['UN', 'Union', 'UNION', 'union'], ['CAP', 'Cap', 'CAP', 'pipe cap'],
        ] as const) {
          out.push({
            sku: `MI-${p}-${d}-${f}-${c}`,
            names: [`${size}" ${full} ${finish} Malleable Iron Class ${cls}`, `${short} ${size} IN ${abbr} MI ${cls}#`],
            asks: [`${size}" ${said} malleable ${buyer} ${cls}#`, `${buyer} ${size} in ${said} mall ${cls} lb`, `${bare(size)} ${said} MI ${buyer}, class ${cls} npt`],
            open: [`${size}" ${said} malleable ${buyer}`, ...(Number.isInteger(dia) ? [`${size} ${said} MI ${buyer}, class ${cls} npt`] : []), `${size}" malleable ${buyer} ${cls}#`],
            price: (0.6 + dia * dia) * (c === '300' ? 2.6 : 1) * (f === 'GAL' ? 1.3 : 1),
          });
        }
      }
      for (const [l, len] of [['CL', 'close'], ['300', '3'], ['400', '4'], ['600', '6']] as const) {
        const inch = len === 'close' ? '' : '"';
        out.push({
          sku: `NIP-${d}-${l}-${f}`,
          names: [`${size}" x ${len}${inch} Pipe Nipple ${finish} Steel`, `NIPPLE ${abbr} STL ${size} X ${len.toUpperCase()}`],
          asks: [`${size} x ${len} ${said} steel nipple`, `${said} steel nipples ${size}" x ${len}${inch}`],
          open: [`${size} ${said} steel nipple`],
          price: 0.5 + dia * 0.9,
        });
      }
    }
    for (const [m, material, abbr, said] of [['BRS', 'Brass', 'BRS', 'brass'], ['316', '316 Stainless Steel', '316 SS', '316 ss']] as const) {
      for (const [e, ends, short, buyer] of [['T', 'Threaded', 'THRD', 'npt'], ['S', m === 'BRS' ? 'Solder' : 'Socket Weld', m === 'BRS' ? 'SWT' : 'SW', m === 'BRS' ? 'sweat' : 'socket weld']] as const) {
        out.push({
          sku: `BV-${d}-${m}-${e}`,
          names: [`${size}" Ball Valve ${material} Full Port ${ends}`, `BALL VLV ${size} IN ${abbr} FP ${short}`],
          asks: [`${size}" ${said} ball valve full port ${buyer}`, `${size} in full port ${said} ball valve, ${buyer}`],
          open: [`${size}" ${said} ball valve full port`, `${size}" ball valve full port ${buyer}`],
          price: (9 + dia * dia * 12) * (m === '316' ? 2.4 : 1),
        });
      }
    }
    for (const [p, full, short, buyer] of [['EL90', '90 Elbow', '90 ELL', '90'], ['EL45', '45 Elbow', '45 ELL', '45'], ['TEE', 'Tee', 'TEE', 'tee'], ['CPL', 'Coupling', 'CPLG', 'coupling']] as const) {
      out.push({
        sku: `CU-${p}-${d}`,
        names: [`${size}" Copper ${full} C x C`, `${size} COPPER ${short} CXC`].slice(1),
        asks: [`${bare(size)} cxc copper ${buyer}`, `${size}" copper ${buyer} sweat`],
        open: [],
        price: 0.7 + dia * dia * 2,
      });
    }
    for (const t of ['K', 'L', 'M']) {
      out.push({
        sku: `CT-${d}-${t}`,
        names: [`${size}" Copper Tube Type ${t} Hard 20 ft`, `COPPER TUBING TYPE ${t} ${size} IN X 20 FT HARD`],
        asks: [`${size}" type ${t} hard copper tube 20 ft`, `${size} in copper tubing type ${t.toLowerCase()} hard 20'`],
        open: [`${size}" hard copper tube 20 ft`],
        price: (4 + dia * 11) * ({ K: 1.4, L: 1, M: 0.8 }[t] ?? 1) * 5,
      });
    }
  }
  for (const [d, size, dia] of SIZES) {
    for (const [s, sch] of [['40', '40'], ['80', '80']] as const) {
      for (const [m, material, abbr, said] of [['PVC', 'PVC', 'PVC', 'pvc'], ['CPVC', 'CPVC', 'CPVC', 'cpvc']] as const) {
        for (const [p, full, short, buyer] of [['EL90', '90 Degree Elbow', '90 ELL', '90 elbow'], ['EL45', '45 Degree Elbow', '45 ELL', '45 ell'], ['TEE', 'Tee', 'TEE', 'tee'], ['CPL', 'Coupling', 'CPLG', 'coupling'], ['CAP', 'Cap', 'CAP', 'cap']] as const) {
          out.push({
            sku: `${m}-${p}-${d}-S${s}`,
            names: [`${size}" ${material} Sch ${sch} ${full} Socket`, `${short} ${abbr} SCH${sch} ${size} IN SOC`],
            asks: [`${size}" sch ${sch} ${said} ${buyer}`, `${size} in ${said} ${buyer} schedule ${sch} slip`],
            open: [`${size}" ${said} ${buyer}`],
            price: (0.4 + dia * dia * 0.7) * (s === '80' ? 2.2 : 1) * (m === 'CPVC' ? 2 : 1),
          });
        }
        out.push({
          sku: `${m}-PIPE-${d}-S${s}`,
          names: [`${size}" ${material} Pipe Sch ${sch} Plain End 20 ft`, `PIPE ${abbr} SCH${sch} ${size} IN X 20 FT PE`],
          asks: [`${size}" sch ${sch} ${said} pipe plain end 20 ft`, `${size} in ${said} pipe sched ${sch} PE 20'`],
          open: [`${size}" ${said} pipe plain end 20 ft`],
          price: (3 + dia * 6) * (s === '80' ? 1.5 : 1) * (m === 'CPVC' ? 2 : 1),
        });
      }
      for (const [g, spec, build, short, buyer] of [['53', 'A53', 'ERW', 'ERW', 'a53 erw'], ['106', 'A106', 'Seamless', 'SMLS', 'a106 smls']] as const) {
        out.push({
          sku: `CSP-${d}-S${s}-${g}`,
          names: [`${size}" Carbon Steel Pipe Sch ${sch} ${spec} ${build} Beveled 21 ft`, `PIPE CS ${size} IN SCH${sch} ${spec} ${short} BE 21 FT`],
          asks: [`${size}" sch ${sch} ${buyer} carbon steel pipe BE 21 ft`, `${size} in carbon steel pipe ${buyer} sch${sch} beveled 21'`],
          open: [`${size}" ${buyer} carbon steel pipe BE 21 ft`, `${size}" sch ${sch} carbon steel pipe BE 21 ft`],
          price: (30 + dia * 38) * (s === '80' ? 1.5 : 1) * (g === '106' ? 1.35 : 1),
        });
      }
    }
  }
  for (const [d, size, dia] of large) {
    for (const [c] of [['150'], ['300']] as const) {
      for (const [m, material, abbr, said] of [['CS', 'A105 Carbon Steel', 'A105 CS', 'a105 cs'], ['304L', '304/304L Stainless Steel', '304/304L SS', '304L ss'], ['316L', '316/316L Stainless Steel', '316/316L SS', '316L ss']] as const) {
        for (const [t, type, short, buyer] of [['WN', 'Weld Neck', 'WN', 'weld neck'], ['SO', 'Slip-On', 'SO', 'slip on'], ['BL', 'Blind', 'BLD', 'blind']] as const) {
          out.push({
            sku: `FLG-${t}-${d}-${c}-${m}`,
            names: [`${size}" ${type} Flange Class ${c} Raised Face ${material}`, `FLANGE ${size} IN ${t === 'BL' ? 'BLIND' : short} ${c}# RF ${abbr}`],
            asks: [`${size}" ${c}# RF ${buyer} flange ${said}`, `${size} in class ${c} ${buyer} flanges raised face ${said}`],
            open: [`${size}" RF ${buyer} flange ${said}`, `${size}" ${c}# RF flange ${said}`],
            price: (14 + dia * 11) * (c === '300' ? 1.7 : 1) * ({ CS: 1, '304L': 2.6, '316L': 3.4 }[m] ?? 1),
          });
        }
      }
      for (const [v, full, short, buyer, k] of [['GV', 'Gate Valve OS&Y', 'GATE VLV OS&Y', 'os&y gate valve', 1], ['CV', 'Swing Check Valve', 'SWING CHECK VLV', 'swing check valve', 0.8]] as const) {
        out.push({
          sku: `${v}-${d}-${c}-CS`,
          names: [`${size}" ${full} Class ${c} Flanged Carbon Steel`, `${short} ${size} IN ${c}# FLGD CS`],
          asks: [`${size}" ${c}# ${buyer} flanged carbon steel`, `${size} in ${buyer} class ${c} cs flanged`],
          open: [`${size}" ${buyer} flanged carbon steel`],
          price: (140 + dia * 120) * (c === '300' ? 1.6 : 1) * k,
        });
      }
    }
  }
  return out;
}

const COLOURS = [['BLK', 'Black', 'black'], ['RED', 'Red', 'red'], ['BLU', 'Blue', 'blue'], ['WHT', 'White', 'white'], ['GRN', 'Green', 'green']] as const;

function electricalDrafts(): Draft[] {
  const out: Draft[] = [];
  for (const [a, awg, k] of [['14', '14', 1], ['12', '12', 1.5], ['10', '10', 2.4], ['8', '8', 4], ['6', '6', 6], ['2', '2', 14], ['10A', '1/0', 24], ['40A', '4/0', 48]] as const) {
    for (const [c, colour, said] of COLOURS) {
      for (const [s, strand, short, buyer] of [['STR', 'Stranded', 'STR', 'stranded'], ['SOL', 'Solid', 'SOL', 'solid']] as const) {
        if (s === 'SOL' && k > 3) continue;
        const light = k <= 4;
        out.push({
          sku: `THHN-${a}-${s}-${c}`,
          names: [`THHN/THWN-2 ${awg} AWG ${strand} Copper ${colour} 600V`, `${awg} AWG THHN ${short} CU ${c}`],
          asks: [`#${awg} thhn ${buyer} ${said}`, `${awg} awg ${buyer} copper thhn ${said}`, `thhn ${awg} ${said} ${buyer}`],
          open: [`#${awg} thhn ${buyer}`, ...(light ? [`${awg} awg thhn ${said}`] : [])],
          price: 0.12 * k,
          unit: 'FT',
        });
      }
    }
  }
  for (const [m, k] of [['14/2', 1], ['14/3', 1.4], ['12/2', 1.5], ['12/3', 2], ['10/2', 2.4], ['10/3', 3.2]] as const) {
    for (const len of ['100', '250']) {
      out.push({
        sku: `NMB-${m.replace('/', '')}-${len}`,
        names: [`NM-B Cable ${m} with Ground Copper ${len} ft`, `${m} NM-B W/G CU ${len} FT`],
        asks: [`${m} romex w/ ground ${len} ft`, `${m.replace('/', '-')} nm-b w/g ${len}'`],
        open: [`${m} romex w/ ground`],
        price: 0.35 * k * Number(len),
      });
    }
    out.push({
      sku: `MC-${m.replace('/', '')}-250`,
      names: [`MC Cable ${m} Aluminum Armor Solid 250 ft`, `${m} MC CABLE ALUMINUM ARMOR SOLID 250 FT`],
      asks: [`${m} mc cable aluminum armor solid 250 ft`, `${m.replace('/', '-')} solid mc cable 250' aluminum armor`],
      open: [`${m} mc cable aluminum armor solid`],
      price: 0.6 * k * 250,
    });
  }
  for (const [d, size, dia] of SIZES.filter((s) => s[2] <= 4)) {
    for (const [t, type, short, said, k] of [['EMT', 'EMT', 'EMT', 'emt', 1], ['RGD', 'Rigid Galvanized', 'RIGID GALV', 'rigid', 3], ['PVC', 'PVC Schedule 40', 'PVC SCH40', 'sch 40 pvc', 0.7], ['PV8', 'PVC Schedule 80', 'PVC SCH80', 'sch 80 pvc', 1]] as const) {
      out.push({
        sku: `${t}-${d}`,
        names: [`${size}" ${type} Conduit 10 ft`, `CONDUIT ${short} ${size} IN X 10 FT`],
        asks: [`${size}" ${said} conduit 10 ft`, `${size} in ${said} conduit 10'`],
        open: [`${size}" conduit 10 ft`, ...(t.startsWith('PV') ? [`${size}" pvc conduit 10 ft`] : [])],
        price: (5 + dia * 7) * k,
      });
    }
    for (const [s, style, abbr, said] of [['SS', 'Set Screw', 'SET SCREW', 'set screw'], ['CP', 'Compression', 'COMP', 'compression']] as const) {
      for (const [m, material, short, buyer] of [['ST', 'Steel', 'STL', 'steel'], ['DC', 'Die Cast Zinc', 'DIE CAST', 'die cast']] as const) {
        for (const [p, full, tight, what] of [['CN', 'Connector', 'CONN', 'connector'], ['CP', 'Coupling', 'CPLG', 'coupling']] as const) {
          out.push({
            sku: `EMT${p}-${d}-${s}-${m}`,
            names: [`${size}" EMT ${style} ${full} ${material}`, `${size} EMT ${tight} ${abbr} ${short}`],
            asks: [`${size}" emt ${said} ${what} ${buyer}`, `${bare(size)} ${buyer} ${said} emt ${what}s`],
            open: [`${size}" emt ${what} ${buyer}`, ...(Number.isInteger(dia) ? [`${size} ${buyer} ${said} emt ${what}s`] : []), `${size}" emt ${said} ${what}`],
            price: (0.5 + dia) * (m === 'ST' ? 1.6 : 1),
          });
        }
      }
    }
  }
  for (const amps of ['15', '20', '30', '40', '50', '60', '100']) {
    for (const [p, volts, words] of [['1', '120', 'single pole'], ['2', '240', '2 pole'], ['3', '240', 'three pole']] as const) {
      for (const [m, mount, short, said] of [['PI', 'Plug-In', 'PLUG-IN', 'plug in'], ['BO', 'Bolt-On', 'BOLT-ON', 'bolt on']] as const) {
        out.push({
          sku: `BRK-${amps}-${p}-${m}`,
          names: [`Circuit Breaker ${amps} Amp ${p} Pole ${volts}V ${mount}`, `CIRCUIT BREAKER ${amps}A ${p}P ${volts}V ${short}`],
          asks: [`${amps}A ${p}P ${volts}V ${said} breaker`, `${amps} amp ${words} ${said} circuit breaker ${volts} volt`],
          open: [`${amps} amp ${words} breaker ${volts}V`, `${amps}A ${said} breaker ${volts}V`],
          price: 6 + Number(p) * 9 + Number(amps) / 5,
        });
      }
    }
  }
  for (const amps of ['30', '60', '100', '200']) {
    for (const [n, rating] of [['1', '1'], ['3R', '3R']] as const) {
      for (const [f, fusing, said] of [['F', 'Fusible', 'fused'], ['N', 'Non-Fusible', 'non fused']] as const) {
        out.push({
          sku: `DSC-${amps}-${n}-${f}`,
          names: [`Safety Switch ${amps} Amp 3 Pole 240V ${fusing} NEMA ${rating}`, `DISCONNECT ${amps}A 3P 240V ${fusing.toUpperCase()} NEMA ${rating}`],
          asks: [`${amps}A 3 pole 240V ${said} disconnect nema ${rating}`, `${amps} amp 3P ${said} safety switch 240 volt NEMA ${rating.toLowerCase()}`],
          open: [`${amps}A 3 pole 240V disconnect nema ${rating}`, `${amps}A 3 pole 240V ${said} disconnect`],
          price: 60 + Number(amps) * 2.2,
        });
      }
    }
  }
  for (const [c, colour, said] of [['WHT', 'White', 'white'], ['IVY', 'Ivory', 'ivory'], ['GRY', 'Gray', 'gray']] as const) {
    for (const [n, config, amps] of [['15', '5-15R', '15'], ['20', '5-20R', '20']] as const) {
      out.push({
        sku: `REC-${n}-${c}`,
        names: [`Duplex Receptacle ${amps}A 125V ${config} ${colour}`, `RECEPTACLE DUPLEX ${config} ${amps}A 125V ${c}`],
        asks: [`${amps}A 125V duplex receptacle ${config} ${said}`, `duplex outlets ${amps} amp 125 volt nema ${config.toLowerCase()} ${said}`],
        open: [`${amps}A 125V duplex receptacle ${config}`],
        price: 1.2 + Number(amps) / 20,
      });
    }
  }
  return out;
}

/** Every fifth item is not carried. The lines are 6 in 10 clear, 2 open, 2 for something not carried. */
export function tradeSupplier(trade: 'pvf' | 'electrical', count = 400, seed = 41): TradeSupplier {
  const random = numbers(seed);
  const all = trade === 'pvf' ? pipeDrafts() : electricalDrafts();
  const carried = all.filter((_, i) => i % 5 !== 3);
  const missing = all.filter((_, i) => i % 5 === 3);
  const items = carried.map((d, i): SupplierItem => ({ sku: d.sku, name: d.names[i % d.names.length]!, unit: d.unit ?? 'EA', listPrice: d.price.toFixed(2) }));
  const withOpen = carried.filter((d) => d.open.length > 0);
  const lines = Array.from({ length: count }, (_, i): SupplierLine => {
    const qty = random.pick([1, 2, 5, 6, 10, 12, 24, 25, 40, 50, 100, 250, 500]);
    if (i % 5 === 1) return { text: random.pick(random.pick(withOpen).open), qty, sku: null, kind: 'open' };
    if (i % 5 === 3) return { text: random.pick(random.pick(missing).asks), qty, sku: null, kind: 'not carried' };
    const d = random.pick(carried);
    return { text: random.pick(d.asks), qty, sku: d.sku, kind: 'clear' };
  });
  return { items, lines };
}
