import { describe, expect, it } from 'vitest';
import { decideFromSearch, evidenceFor, loadDefaultPack, unreadWords, withoutQuantity } from '../index.js';

/** What the rules do with a line when the company sells these items. Lines and items are made up. */
function pick(trade: string, text: string, names: readonly string[], qty: number | null = 1000): string | null {
  const pack = loadDefaultPack(trade);
  const line = { raw_text: text, qty };
  const requested = pack.extract(withoutQuantity(line, pack));
  const unread = unreadWords(line, pack);
  const all = names.map((name) => {
    const evidence = evidenceFor(requested, { name }, pack, unread);
    return { catalogItemId: name, sku: name, name, score: 1, stage: 'RETRIEVAL' as const, evidence, conflicts: evidence.filter((e) => e.state === 'conflict') as never };
  });
  return decideFromSearch(all).chosen?.name ?? null;
}

const BOLTS = [
  'Hex Cap Screw 1/2-20 x 2-3/4 Grade 8 Yellow Zinc',
  'Hex Cap Screw 1/2-20 x 2-3/4 Grade 8 Zinc',
  'Hex Cap Screw 1/2-20 x 2-3/4 Grade 5 Zinc',
  'Hex Cap Screw 1/2-20 x 2-3/4 18-8 Stainless Steel',
  'Hex Cap Screw M10-1.5 x 45 DIN 933 Class 10.9 Zinc',
  'Hex Cap Screw M10-1.5 x 45 A2 Stainless Steel',
  'Hex Cap Screw M10-1.5 x 45 A4 Stainless Steel',
  'Carriage Bolt 1/2-13 x 7 Zinc',
  'Finished Hex Nut 7/16-20 Grade 8 Yellow Zinc',
  'Finished Hex Nut 7/16-20 Grade 5 Zinc',
  'Nylon Insert Lock Nut 7/16-20 18-8 Stainless Steel',
  'Hex Jam Nut 7/16-20 Zinc',
  'Machine Screw Hex Nut 8-32 Zinc',
  'Phillips Pan Head Machine Screw 8-32 x 1/2 Zinc',
  'Phillips Flat Head Machine Screw 8-32 x 1/2 Zinc',
  'Phillips Pan Head Sheet Metal Screw #8 x 1/2 18-8 Stainless Steel',
  'Phillips Pan Head Sheet Metal Screw #8 x 1/2 Zinc',
  'Socket Set Screw Cup Point M8-1.25 x 10 A2 Stainless Steel',
  'Flat Washer 7/16 USS Zinc',
  'Flat Washer 7/16 SAE Zinc',
  'Split Lock Washer 7/16 Zinc',
  'Threaded Rod 7/16-14 x 3 ft 18-8 Stainless Steel',
];

describe('shorthand of the fastener trade', () => {
  it.each([
    ['HCS 1/2-20 X2.75 YZ8', BOLTS[0]],
    ['HCS1/2-20X2-3/4 YZ 8', BOLTS[0]],
    ['HCS 1/2-20X2 3/4YZ8', BOLTS[0]],
    ['HCS 1/2-20 X 2.75 Z8', BOLTS[1]],
    ['HCS 1/2-20X2.75 Z 5', BOLTS[2]],
    ['1/2-20X2 3/4 316 S/S HCS', null],
    ['M10X45 933-10.9 HCSZ', BOLTS[4]],
    ['M10 X 45 HCS A-2', BOLTS[5]],
    ['M10 X 45 HCS A-4', BOLTS[6]],
    ['CB 1/2-13 X 7 Z', BOLTS[7]],
    ['CB1/2-13X7 ZINC PL', BOLTS[7]],
    ['7/16-20 FHNYZ8', BOLTS[8]],
    ['7/16-20 FHN Z 5', BOLTS[9]],
    ['7/16-20 18-8SS NYLOCK', BOLTS[10]],
    ['7/16-20HX JAM Z', BOLTS[11]],
    ['8-32 MACH SCR NUT Z', BOLTS[12]],
    ['8-32X1/2 PPH MS Z', BOLTS[13]],
    ['FPHMS 8-32 X 1/2 Z', BOLTS[14]],
    ['8 X 1/2 PH PAN HD SMS 18-8', BOLTS[15]],
    ['NO. 8X1/2 PPHSMS Z', BOLTS[16]],
    ['M8 X 10 SSS CUP A-2', BOLTS[17]],
    ['7/16 USS F/W Z', BOLTS[18]],
    ['7/16 SAE FW ZP', BOLTS[19]],
    ['7/16MEDSPLIT L/W Z', BOLTS[20]],
    ["T-ROD 18-8 7/16-14X3'", BOLTS[21]],
  ])('%s', (line, item) => expect(pick('fasteners', line, BOLTS)).toBe(item));

  it.each([
    // The finish is there, the grade is not.
    ['HCS 1/2-20 X 2.75 Z'],
    // Two kinds of flat washer, and the buyer says neither.
    ['7/16 F/W Z'],
    // Asked for from one country, in a keg, or by the pack: the item does not say so.
    ['HCS 1/2-20 X2.75 YZ8 USA'],
    ['CB 1/2-13 X 7 Z KEG'],
    ['CB 1/2-13 X 7 Z 25PK'],
    // A tap that cuts a thread is a tool.
    ['TAP 7/16-20 HSS'],
  ])('%s is left to a person', (line) => expect(pick('fasteners', line, BOLTS)).toBeNull());

  it('keeps products apart that are only alike', () => {
    const drilling = 'Phillips Pan Head Self-Drilling Screw #8 x 3/4 Zinc';
    expect(pick('fasteners', '8 X 3/4 PPH SMS Z', [drilling])).toBeNull();
    expect(pick('fasteners', '#8 x 3/4 phillips pan head self tapping screw zinc', [drilling])).toBeNull();
    expect(pick('fasteners', '#8 x 3/4 phillips pan head self tapping screw zinc', ['Phillips Pan Head Sheet Metal Screw #8 x 3/4 Zinc'])).not.toBeNull();
    expect(pick('fasteners', 'M10 SPLIT L/W Z', ['Split Lock Washer M10 Class 8 Zinc'])).toBeNull();
    expect(pick('fasteners', 'M4 X 6 SSS CUP A-2', ['Socket Set Screw Cup Point M4-0.7 x 6-1/2 A2 Stainless Steel'])).toBeNull();
    expect(pick('fasteners', 'HCS 1/2-20 X 2.75 GR8 YZ', ['Hex Tap Bolt 1/2-20 x 2-3/4 Grade 8 Yellow Zinc'])).toBeNull();
  });

  it('asks which stainless, also where it is written short', () => {
    expect(pick('fasteners', 'S/S HCS 1/2-13X2', ['Hex Cap Screw 1/2-13 x 2 18-8 Stainless Steel'])).toBeNull();
  });

  it('reads sizes that run into something else', () => {
    const read = (text: string) => loadDefaultPack('fasteners').extract(text);
    // The dash was left out. Nobody writes five and a half as eleven halves.
    expect(read('HCS1/4-20X11/2YZ8').length).toBe(1.5);
    expect(read('HCS 5/8-11 X 21/4 Z5').length).toBe(2.25);
    expect(read('HCS 5/8-11 X 15/16 Z5').length).toBe(0.9375);
    // Never a part of a number.
    expect(read('M14X1.5ZNYLOCKNUT').length).toBeUndefined();
    expect(read('M12-1.75DN934HNZ10').length).toBeUndefined();
    // DIN 960 and 961 are the fine threads, and M10 has two of those.
    expect(read('M10X50 961-10.9 HCSZ')).toMatchObject({ diameter: '10 mm', length: '50 mm' });
    expect(read('M10X50 961-10.9 HCSZ').thread_pitch).toBeUndefined();
    expect(read('M10-1.25X50 DIN 961 10.9').thread_pitch).toBe('1.25 mm');
    expect(read('8-18 X 1 HWH SDS')).toMatchObject({ product: 'self_drilling_screw', head: 'hex_washer', thread_pitch: '18 tpi', length: 1 });
    expect(read('PPH SMS 10X1.5Z')).toMatchObject({ product: 'tapping_screw', head: 'pan', drive: 'phillips', diameter: 0.19, length: 1.5, finish: 'zinc' });
  });

  it('does not take the quantity at the end for a grade', () => {
    expect(pick('fasteners', 'HCS 1/2-20 X 2.75 Z 5', BOLTS, 5)).toBeNull();
    expect(pick('fasteners', 'CB 1/2-13 X 7 Z 40', BOLTS, 40)).toBe(BOLTS[7]);
  });
});

const PIPE = [
  '90 Degree Elbow, PVC, Schedule 80, Socket x Socket, 5 in',
  '90 Degree Elbow, PVC, Schedule 40, Socket x Socket, 5 in',
  '90 Degree Elbow, CPVC, Schedule 80, Socket x Socket, 5 in',
  'Nipple, PVC, Schedule 80, 2 x 9 in',
  'Coupling, Copper, Copper Solder x Copper Solder, 3/4 in',
  'Coupling, Copper, Copper Solder x Copper Solder, 5 in',
  'Adapter, Brass, Press x Male Thread, 2 in',
  'Adapter, Brass, Press x Female Thread, 2 in',
  'Union, Brass, Press x Press, 3/4 in, Lead Free',
  'Union, Brass, Copper Solder x Copper Solder, 3/4 in',
  '45 Degree Street Elbow, Copper, Fitting x Copper Solder, 2 in',
  '45 Degree Elbow, Copper, Copper Solder x Copper Solder, 2 in',
  'Ball Valve, Full Port, Stainless Steel, 3/4 in',
  'Butterfly Valve, Ductile Iron, 5 in',
  'Water Heater, Electric, 50 gal',
  'Water Heater, Gas, 50 gal',
  'No-Hub 1/8 Bend, 5 in, Cast Iron',
  'No-Hub 1/4 Bend, 5 in, Cast Iron',
  'Companion Flange, 5 in, Copper Solder, Class 150',
  'Flange Gasket, 5 in, Class 150, Neoprene, 1/8 in Thick, Full Face',
  'Nipple, Galvanized Steel, Schedule 40, 1/2 x 4 in',
];

describe('shorthand of the pipe trade', () => {
  it.each([
    ['5IN SXS PVC80 90 ELL', PIPE[0]],
    ['5IN PVC40 90ELL', PIPE[1]],
    ['5IN CPVC80 90D ELL', PIPE[2]],
    ['2X9 P80 NIPPLE', PIPE[3]],
    ['3/4 CXC CPLG', PIPE[4]],
    ['2IN PXM BRS ADPT', PIPE[6]],
    ['2IN PXF BRASS ADAPTER', PIPE[7]],
    ['3/4 PXP BRS UNION LF', PIPE[8]],
    ['2IN FTGXC ST 45 ELL', PIPE[10]],
    ['3/4 FP SS BLVLV', PIPE[12]],
    ['5IN DI BFVLV', PIPE[13]],
    ['50GAL ELEC WTR HTR', PIPE[14]],
    ['50 GAL GAS WTR HTR', PIPE[15]],
    ['5IN CI NH 1/8 BEND', PIPE[16]],
    ['1/4 BEND CI NH 5IN', PIPE[17]],
    ['5IN CXC 150# COMP FLG COPPER', null],
    ['5IN 150# NEOPRENE 1/8 FF GASKET', PIPE[19]],
    ['1/2X4 NIPPLE GALV 040', PIPE[20]],
  ])('%s', (line, item) => expect(pick('pvf', line, PIPE)).toBe(item));

  it('knows a companion flange from a compression fitting', () => {
    const pack = loadDefaultPack('pvf');
    expect(pack.extract('5IN CXC 150# COMP FLG').ends).toBe('solder');
    expect(pack.extract('1/2 COMP X MIP ADAPTER').ends).toBe('compression x male_threaded');
  });

  it('reads an eighth bend as its angle, never as a size of 1/8', () => {
    const pack = loadDefaultPack('pvf');
    expect(pack.extract('1/8 BEND NH')).toMatchObject({ product: 'elbow', angle: '45 deg' });
    expect(pack.extract('1/8 BEND NH').nominal_size).toBeUndefined();
  });

  it('asks about a number at the start without a mark, which is a size or a second quantity', () => {
    for (const qty of [1, 5, 12, null]) expect(pick('pvf', '5 PVC S80 SXS 90 ELL', PIPE, qty)).toBeNull();
    expect(pick('pvf', '5" PVC S80 SXS 90 ELL', PIPE, 12)).toBe(PIPE[0]);
  });

  it('reads the class without its sign, the length, and the wall type of tube', () => {
    const read = (text: string) => loadDefaultPack('pvf').extract(text);
    expect(read('COUPLING GALV 150 1/2 NPT')).toMatchObject({ pressure_class: 'class 150', nominal_size: 'nps 1/2' });
    expect(read('4IN 150 NEOPRENE 1/8 FF GASKET').pressure_class).toBe('class 150');
    expect(read('3X20 PVC S40 PIPE')).toMatchObject({ nominal_size: 'nps 3', length: '20 ft' });
    expect(read(`3/8"X50' COPPER TUBE`)).toMatchObject({ nominal_size: 'nps 3/8', length: '50 ft' });
    expect(read('3/4 L HARD COPPER TUBE')).toMatchObject({ nominal_size: 'nps 3/4', tube_type: 'type_l' });
    // A tee of 3 x 3 x 2 has no length.
    expect(read('3X3X2 PVC TEE').length).toBeUndefined();
  });

  it.each([
    ['PXP UNION BRS'],
    ['5IN PVC80 ELL'],
    ['3/4 CXC UNION'],
    ['3/4 FTGXC CPLG'],
  ])('%s is left to a person', (line) => expect(pick('pvf', line, PIPE)).toBeNull());
});

const ELECTRICAL = [
  'Building Wire, THHN, 2/0 AWG, Stranded, Red, Copper',
  'Building Wire, THHN, 2/0 AWG, Stranded, Black, Copper',
  'Building Wire, THHN, 14 AWG, Stranded, Green, Copper',
  'Building Wire, THHN, 14 AWG, Solid, Green, Copper',
  'Weatherproof Cover, 3 Gang, Vertical',
  'Weatherproof Cover, 2 Gang, Vertical',
  'Metal Halide Ballast, 150 W',
  'Conduit Elbow, PVC, Schedule 80, 3 in, 90 Degree',
  'Conduit Elbow, PVC, Schedule 40, 3 in, 90 Degree',
  'Pull Rope, 1/4 in, 600 ft',
  'Mud Ring, Round, Adjustable, Steel, 1/2 in',
  'Lithium-Ion Battery, 3200 mAh',
  'Tray Cable, 12 AWG, 3 Conductor, Copper',
];

describe('shorthand of the electrical trade', () => {
  it.each([
    ['THHN 2/0STR RED', ELECTRICAL[0]],
    ['THHN-14-GRN-19STR-CU', ELECTRICAL[2]],
    ['THHN-14-GRN-STR-CU', ELECTRICAL[2]],
    ['3G VERT WP CVR', ELECTRICAL[4]],
    ['3G VERTICAL WP CVR', ELECTRICAL[4]],
    ['150W MH BALLAST', ELECTRICAL[6]],
    ['3IN-PVC-SCH-80-90D-ELL', ELECTRICAL[7]],
    ['1/4X600FT PULL ROPE', ELECTRICAL[9]],
    ['1/2 STL RND ADJ MUD RINGS', ELECTRICAL[10]],
    ['LITHIUM-ION BATTERY 3,200MAH', ELECTRICAL[11]],
    ['TRAY CABLE 12 AWG THREE CONDUCTOR CU', ELECTRICAL[12]],
    ['THHN 14 AWG 1-CONDUCTOR SOLID GREEN', ELECTRICAL[3]],
  ])('%s', (line, item) => expect(pick('electrical', line, ELECTRICAL)).toBe(item));
});

it('does not mind that a line says the same thing twice', () => {
  const pvf = loadDefaultPack('pvf');
  expect(pvf.unread('NIPPLE GALV 040 1/2X4 1/2"X 4" SCHEDULE 40')).toEqual([]);
  // Another size is another size.
  expect(pvf.unread('NIPPLE GALV 040 1/2X4 3/4"X 4"')).not.toEqual([]);
  const electrical = loadDefaultPack('electrical');
  expect(electrical.unread('MC CABLE 12/3 AWG 3 CONDUCTOR COPPER')).toEqual([]);
  expect(electrical.unread('MC CABLE 12/3 AWG 4 CONDUCTOR COPPER')).not.toEqual([]);
  expect(electrical.extract('ELECTRONIC BALLAST T8 2 LAMPS 120V').product).toBe('ballast');
});

it('looks for the words in full in the catalog', () => {
  expect(loadDefaultPack('fasteners').cleanQueryText('CB3/8-16X5 Z')).toBe('carriage bolt 3/8-16x5 zinc');
  expect(loadDefaultPack('pvf').cleanQueryText('3IN PVC80 CPLG')).toContain('pvc sch80 cplg');
});
