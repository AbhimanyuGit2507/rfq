import { describe, expect, it } from 'vitest';
import { compareAttributes, decideFromSearch, evidenceFor, loadDefaultPack } from '../index.js';

const pvf = loadDefaultPack('pvf');
const electrical = loadDefaultPack('electrical');

/** What a supplier with only these items answers to one line. */
function answer(pack: typeof pvf, text: string, shelf: string[]) {
  const requested = pack.extract(text);
  const unread = pack.unread(text);
  const decision = decideFromSearch(
    shelf.map((name) => {
      const evidence = evidenceFor(requested, { name }, pack, unread);
      return { catalogItemId: name, sku: name, name, score: 1, stage: 'RETRIEVAL' as const, evidence, conflicts: evidence.filter((e) => e.state === 'conflict') as never };
    }),
  );
  return { item: decision.chosen?.name ?? null, why: decision.reason };
}

describe('pipe, valves and fittings', () => {
  it.each([
    ['2" 150# ball valve brass threaded', { nominal_size: 'nps 2', product: 'ball_valve', material: 'brass', ends: 'threaded', pressure_class: 'class 150' }],
    ['2 in class 150 RF weld neck flange 304L', { nominal_size: 'nps 2', product: 'flange', flange_type: 'weld_neck', face: 'raised_face', material: 'stainless_304l', pressure_class: 'class 150' }],
    ['4" sch 40 A106 B smls pipe BE 21 ft', { nominal_size: 'nps 4', product: 'pipe', schedule: 'sch40', construction: 'seamless', pipe_ends: 'beveled', length: '21 ft' }],
    ['1" x 3/4" black malleable reducing tee 150#', { nominal_size: 'nps 1 x 3/4', product: 'tee', material: 'malleable_iron', finish: 'black', pressure_class: 'class 150', ends: 'threaded' }],
    ['3/4 cxc copper 90', { nominal_size: 'nps 3/4', product: 'elbow', angle: '90 deg', material: 'copper', ends: 'solder' }],
    ['6" gate valve OS&Y 125# IFFM', { nominal_size: 'nps 6', product: 'gate_valve', stem: 'os_y', pressure_class: 'class 125', ends: 'flanged' }],
    ['1/2" NPT 3000# forged steel coupling A105', { nominal_size: 'nps 1/2', product: 'coupling', material: 'forged_steel', pressure_class: 'class 3000', ends: 'threaded' }],
    ['2" PVC sch80 90 elbow socket', { nominal_size: 'nps 2', product: 'elbow', angle: '90 deg', schedule: 'sch80', material: 'pvc', ends: 'socket' }],
    ['1-1/2 IN GALV NIPPLE X 6', { product: 'nipple', finish: 'galvanized', nominal_size: 'nps 1-1/2', length: '6 in' }],
    ['1/2 x 6 black nipple', { product: 'nipple', finish: 'black', nominal_size: 'nps 1/2', length: '6 in' }],
    ['3/4 x close brass nipple', { product: 'nipple', material: 'brass', nominal_size: 'nps 3/4', length: 'close' }],
    ['DN50 316 ball valve full port 1000 WOG', { nominal_size: 'dn 50', product: 'ball_valve', material: 'stainless_316', port: 'full_port', rating: '1000 wog' }],
    ['1" type L copper tube 20 ft', { nominal_size: 'nps 1', product: 'tube', tube_type: 'type_l', material: 'copper', length: '20 ft' }],
    ['2 inch swing check valve bronze class 125', { nominal_size: 'nps 2', product: 'swing_check_valve', material: 'bronze', pressure_class: 'class 125' }],
    ['1.5" pvc male adapter mpt x slip', { nominal_size: 'nps 1-1/2', product: 'male_adapter', material: 'pvc', ends: 'male_threaded x socket' }],
    ['TEE 2 X 2 X 2 IN BLK MI', { nominal_size: 'nps 2', product: 'tee' }],
    ['45 ELL 1-1/4 GALV MI 150#', { nominal_size: 'nps 1-1/4', product: 'elbow', angle: '45 deg', finish: 'galvanized' }],
    ['pipe cap 2" galv', { nominal_size: 'nps 2', product: 'cap', finish: 'galvanized' }],
  ])('reads %s', (text, facts) => {
    expect(pvf.extract(text)).toMatchObject(facts);
  });

  it.each([
    ['3" 150# RF slip on flange a105', { spec: 'a105', material: 'carbon_steel' }],
    ['2" pipe sch 40 a53 gr b erw 21 ft', { spec: 'a53', material: 'carbon_steel', construction: 'welded' }],
    ['4 in 90 LR ell sch 40 wpb bw', { spec: 'a234_wpb', material: 'carbon_steel' }],
    ['2 in sch 10 a312 304L pipe welded', { spec: 'a312', material: 'stainless_304l' }],
    ['8 3/4 malleable 90 ell 150#', { nominal_size: 'nps 3/4' }],
    ['8 3/4" malleable 90 ell 150#', { nominal_size: 'nps 3/4' }],
    ['1 1/2 malleable 90 ell 150#', { nominal_size: 'nps 1 1/2' }],
    ['2-1/2" sch 40 pvc coupling', { nominal_size: 'nps 2-1/2' }],
    ['1/2 x 4-3/4 galv nipple', { nominal_size: 'nps 1/2', length: '4-3/4 in' }],
  ])('knows the usual specifications and that there is no pipe of 8-3/4: %s', (text, facts) => {
    expect(pvf.extract(text)).toMatchObject(facts);
  });

  it('never gives A53 pipe for A106, and says that A105 is carbon steel', () => {
    expect(answer(pvf, '2 in sch 40 a106 smls pipe beveled 21 ft', ['2" PIPE SCH 40 A53 SMLS BE 21 FT']).item).toBeNull();
    const flange = '3" Slip On Flange Class 150 Raised Face A105 Carbon Steel';
    expect(answer(pvf, '3" 150# RF slip on flange a105', [flange]).item).toBe(flange);
    expect(answer(pvf, '3" 150# RF slip on flange carbon steel', [flange]).item).toBe(flange);
    expect(answer(pvf, '3" 150# RF slip on flange a105n', [flange]).item).toBeNull();
  });

  it('does not take a length, a count or a weight for a schedule or a class', () => {
    expect(pvf.extract('4 in pvc pipe 40 ft')).toMatchObject({ length: '40 ft' });
    expect(pvf.extract('4 in pvc pipe 40 ft').schedule).toBeUndefined();
    expect(pvf.extract('2 in brass ball valve 300').pressure_class).toBeUndefined();
    expect(pvf.unread('2 in brass ball valve 300')).toContain('300');
  });

  it('asks which stainless, and never takes “ss” for 304', () => {
    const shelf = ['BALL VALVE 1 IN 304 SS THREADED FULL PORT', 'BALL VALVE 1 IN BRASS THREADED FULL PORT'];
    expect(pvf.extract('1 in ss ball valve').material).toBe('stainless');
    expect(answer(pvf, '1 in ss ball valve threaded full port', shelf).item).toBeNull();
    expect(answer(pvf, '1 in 304 ss ball valve npt full port', shelf).item).toBe(shelf[0]);
  });

  it('takes a dual certified part for either grade, and not the other way round', () => {
    const state = (a: string, b: string) => compareAttributes(pvf.spec, pvf.extract(a), pvf.extract(b)).find((e) => e.attribute === 'material')?.state;
    expect(state('2 in 304 flange', 'FLANGE 2 IN 304/304L')).toBe('match');
    expect(state('2 in 304L flange', 'FLANGE 2 IN 304/304L')).toBe('match');
    expect(state('2 in 304L flange', 'FLANGE 2 IN 304')).toBe('conflict');
    expect(state('2 in 304/304L flange', 'FLANGE 2 IN 304')).toBe('item_less_specific');
  });

  it.each([
    ['2 in black malleable 90 150#', ['2" 45 DEG ELL BLK MI 150#']],
    ['1 in brass ball valve threaded', ['1" BALL VALVE BRASS SWEAT', '1-1/4" BALL VALVE BRASS THRD']],
    ['2 in pvc pipe sch 40 20 ft', ['2" PVC PIPE SCH 80 X 20 FT']],
    ['4 in 150# slip on flange rf cs', ['4" 150# WELD NECK FLANGE RF CS', '4" 300# SLIP ON FLANGE RF CS']],
    ['1/2 x 4 black nipple', ['1/2 X 6 BLK STEEL NIPPLE']],
  ])('fills in nothing for “%s” when only something else is on the shelf', (text, shelf) => {
    expect(answer(pvf, text, shelf).item).toBeNull();
  });

  it('takes a whole number before an item name for its size, and in a line for a possible quantity', () => {
    expect(answer(pvf, '1" copper tee sweat', ['1 COPPER TEE CXC', '3/4 COPPER TEE CXC']).item).toBe('1 COPPER TEE CXC');
    expect(answer(pvf, '1 copper tee sweat', ['1 COPPER TEE CXC']).item).toBeNull();
    expect(answer(pvf, '2 in brass ball valve threaded', ['2 PIECE BALL VALVE BRASS THREADED']).item).toBeNull();
  });

  it('asks about what the buyer left out, even when one item has it', () => {
    expect(answer(pvf, '2 in elbow black malleable 150#', ['2" 45 DEG ELL BLK MI 150#'])).toEqual({ item: null, why: 'Buyer did not give the angle, item is 45 deg' });
    // A number in an item name that nobody has read may be its class.
    expect(answer(pvf, '1 in tee black malleable', ['1 IN TEE BLK MI 300']).item).toBeNull();
    // Lead free is a legal matter for drinking water.
    expect(answer(pvf, '1 in lead free brass ball valve threaded', ['1 IN BALL VALVE BRASS THREADED']).item).toBeNull();
  });
});

describe('electrical', () => {
  it.each([
    ['12 AWG THHN stranded black', { gauge: '12 awg', product: 'wire', insulation: 'thhn', stranding: 'stranded', color: 'black', conductor: 'copper' }],
    ['#12 THHN black', { gauge: '12 awg', insulation: 'thhn', color: 'black' }],
    ['4/0 AWG XHHW-2 aluminum', { gauge: '4/0 awg', insulation: 'xhhw', conductor: 'aluminum' }],
    ['500 MCM THHN copper', { gauge: '500 kcmil', insulation: 'thhn', conductor: 'copper', stranding: 'stranded' }],
    ['12/2 romex w/ ground 250 ft', { gauge: '12 awg', conductors: '2', insulation: 'nm_b', length: '250 ft' }],
    ['10-3 SOOW cord', { gauge: '10 awg', conductors: '3', insulation: 'soow' }],
    ['3/4" EMT conduit 10 ft', { trade_size: '3/4', product: 'conduit', conduit_type: 'emt', length: '10 ft' }],
    ['2" rigid galvanized conduit', { trade_size: '2', product: 'conduit', conduit_type: 'rigid' }],
    ['1/2 in EMT set screw connector steel', { trade_size: '1/2', product: 'connector', conduit_type: 'emt', fitting_style: 'set_screw', material: 'steel' }],
    ['20A 1 pole breaker plug in', { amps: '20 a', poles: '1 pole', product: 'breaker', mounting: 'plug_in' }],
    ['100 amp 3P 480V bolt-on circuit breaker', { amps: '100 a', poles: '3 pole', voltage: '480v', product: 'breaker', mounting: 'bolt_on' }],
    ['30 amp 240V 2P NEMA 3R disconnect non-fused', { amps: '30 a', poles: '2 pole', voltage: '240v', nema_rating: 'nema_3r', product: 'disconnect', fusing: 'non_fused' }],
    ['LED high bay 150W 5000K 120-277V', { watts: '150w', color_temperature: '5000k', voltage: '120/277v' }],
    ['duplex receptacle 5-20R 20A 125V white', { product: 'receptacle', configuration: '5-20r', amps: '20 a', voltage: '125v', color: 'white' }],
    ['12 x 12 x 6 junction box NEMA 4X', { trade_size: '12 x 12 x 6', product: 'box', nema_rating: 'nema_4x' }],
  ])('reads %s', (text, facts) => {
    expect(electrical.extract(text)).toMatchObject(facts);
  });

  it.each([
    ['20A 1 pole breaker', ['CIRCUIT BREAKER 20A 2P PLUG-IN', 'CIRCUIT BREAKER 15A 1P PLUG-IN']],
    ['3/4 EMT connector set screw steel', ['3/4 EMT CONNECTOR COMPRESSION STEEL', '1 EMT CONNECTOR SET SCREW STEEL']],
    ['12 AWG THHN stranded black', ['THHN 12 AWG SOLID BLACK', 'THHN 12 AWG STR RED', 'THHN 10 AWG STR BLACK']],
    ['12/2 romex 250 ft', ['12/3 NM-B W/G 250 FT', '14/2 NM-B W/G 250 FT']],
    ['30A 2 pole disconnect fused 240V nema 3R', ['DISCONNECT 30A 2P 240V NON-FUSED NEMA 3R', 'DISCONNECT 30A 2P 240V FUSED NEMA 1']],
  ])('fills in nothing for “%s” when only something else is on the shelf', (text, shelf) => {
    expect(answer(electrical, text, shelf).item).toBeNull();
  });

  it('finds an item however the two sides write it', () => {
    expect(answer(electrical, '#12 thhn stranded black', ['THHN/THWN-2 12 AWG STR CU BLK 600V', 'THHN/THWN-2 12 AWG STR CU RED 600V']).item).toBe('THHN/THWN-2 12 AWG STR CU BLK 600V');
    expect(answer(electrical, '12-2 romex w/ground 250 ft', ['12/2 NM-B W/G 250 FT', '12/3 NM-B W/G 250 FT']).item).toBe('12/2 NM-B W/G 250 FT');
    expect(answer(electrical, '3/4 emt 10 ft', ['3/4 IN EMT CONDUIT 10 FT', '1/2 IN EMT CONDUIT 10 FT']).item).toBe('3/4 IN EMT CONDUIT 10 FT');
  });

  it('asks for the colour or the stranding when it was left out', () => {
    expect(answer(electrical, '#12 thhn stranded', ['THHN 12 AWG STR BLK']).item).toBeNull();
    expect(answer(electrical, '#12 thhn black', ['THHN 12 AWG STR BLK']).item).toBeNull();
  });
});

describe('two products in one line, and products that are nearly the same', () => {
  it.each([
    [electrical, '1 in rigid conduit with coupling', ['1 IN RIGID CONDUIT', '1 IN RIGID COUPLING']],
    [electrical, '1 in rigid coupling', ['1 IN RIGID CONDUIT W/ COUPLING']],
    [electrical, '200 amp main breaker panel', ['200A MAIN BREAKER', '200A MAIN LUG PANEL']],
    [electrical, '200A main breaker load center', ['200A MAIN BREAKER', '200A MAIN LUG LOAD CENTER', '200A LOAD CENTER']],
    [electrical, '200A panel with main breaker', ['200A MAIN BREAKER']],
    [electrical, '3/4 emt one hole strap', ['3/4 EMT TWO HOLE STRAP', '3/4 EMT STRAP']],
    [electrical, '3/4 rigid LB', ['3/4 RIGID LL CONDUIT BODY', '3/4 RIGID CONDUIT BODY']],
    [electrical, '3/4 in lfnc conduit 100 ft', ['3/4 IN LFMC CONDUIT 100 FT']],
    [electrical, '150W LED wall pack 5000K', ['150W LED HIGH BAY 5000K', '150W LED FIXTURE 5000K']],
    [electrical, '4 in square blank cover', ['4 IN SQUARE MUD RING']],
    [electrical, '4 in device box', ['4 IN HANDY BOX']],
    [electrical, '20A duplex outlet 125V', ['20A SINGLE RECEPTACLE 125V']],
    [electrical, '6 x 6 junction box nema 3r', ['JUNCTION BOX 6X6X4 NEMA 3R', 'JUNCTION BOX 6X6X6 NEMA 3R']],
    [electrical, '6 x 6 x 6 pull box nema 1', ['PULL BOX 6 X 6 NEMA 1']],
    [pvf, '2 in galvanized steel pipe with coupling', ['2 IN GALVANIZED STEEL PIPE', '2 IN GALVANIZED STEEL COUPLING']],
    [pvf, '6 in 150# rf flange with gasket', ['6 IN 150# RF FLANGE GASKET', '6 IN 150# RF WELD NECK FLANGE']],
    [pvf, '4 in 150# flange and bolt set', ['4 IN 150# FLANGE BOLT SET']],
    [pvf, '2 in clevis hanger galvanized', ['2 IN HANGER GALVANIZED']],
    [pvf, '2 in swing check valve bronze threaded', ['2 IN CHECK VALVE BRONZE THREADED']],
    [pvf, '1/2 angle stop brass', ['1/2 ANGLE VALVE BRASS']],
  ])('%# does not fill in', (pack, text, shelf) => {
    expect(answer(pack, text, shelf).item).toBeNull();
  });

  it.each([
    [electrical, '200A main breaker panel', '200A MAIN BREAKER LOAD CENTER'],
    [electrical, '200A MLO panel', '200A MAIN LUG LOAD CENTER'],
    [electrical, '3/4 emt one hole strap', '3/4 EMT 1 HOLE STRAP'],
    [electrical, '3/4 rigid LB', '3/4 RIGID LB CONDUIT BODY'],
    [electrical, '3/4 liquid tight connector', '3/4 LIQUIDTIGHT CONNECTOR'],
    [electrical, '3/4 emt conduit strap', '3/4 EMT STRAP'],
    [electrical, '20A duplex outlet 125V', '20A DUPLEX RECEPTACLE 125V'],
    [electrical, '6 x 6 x 6 pull box nema 1', 'PULL BOX 6X6X6 NEMA 1'],
    [pvf, '2 in galvanized steel pipe coupling', '2 IN GALVANIZED STEEL COUPLING'],
    [pvf, '2 x 2 x 2 galvanized malleable tee 150#', '2 GALV MALLEABLE TEE CLASS 150'],
    [pvf, '2 in clevis hanger galvanized', '2 IN CLEVIS HANGER GALVANIZED'],
  ])('%# fills in', (pack, text, name) => {
    expect(answer(pack, text, [name]).item).toBe(name);
  });
});

it.each(['fasteners', 'pvf', 'electrical'])('reads long junk quickly in %s', (id) => {
  const pack = loadDefaultPack(id);
  for (const junk of ['1-1/2 x ', '1', '1 ', '1-', 'nipple 1 x ', 'copper 90 ', 'nema 5-20 ', "1' x ", '1/2 "x ', ' ', 'valve pipe ']) {
    const started = performance.now();
    pack.extract(`1${junk.repeat(Math.ceil(5_000 / junk.length))}!`);
    expect(performance.now() - started, junk).toBeLessThan(250);
  }
});
