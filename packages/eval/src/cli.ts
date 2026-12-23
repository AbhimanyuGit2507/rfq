import fs from 'node:fs';
import path from 'node:path';
import { loadGoldenCases, scoreEvalSuite } from './runner.js';

const goldenDir = [
  path.resolve(process.cwd(), 'golden'),
  path.resolve(process.cwd(), '..', '..', 'golden'),
].find((p) => fs.existsSync(p)) ?? path.resolve(process.cwd(), 'golden');
const cases = loadGoldenCases(goldenDir);
const simulated = cases.map((expected) => ({
  expected,
  actual: {
    caseId: expected.caseId,
    intent: expected.intents[0] ?? 'NEW_RFQ',
    customerErpId: expected.customerErpId,
    lines: expected.lines.map((l) => ({
      lineNo: l.lineNo,
      qty: l.qty,
      uom: l.uom,
      chosenSku: l.expectedSku,
      top3Skus: l.expectedSku ? [l.expectedSku] : [],
      stage: 'EXACT',
      confidence: 0.99,
    })),
    costUsd: 0.0002,
    latencyMs: 120,
  },
}));

const report = scoreEvalSuite(simulated);
console.log(JSON.stringify(report, null, 2));

