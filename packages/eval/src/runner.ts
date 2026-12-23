import fs from 'node:fs';
import path from 'node:path';
import { EvalCaseExpected } from './types.js';

export interface EvalCaseActual {
  caseId: string;
  intent: string;
  customerErpId: string | null;
  lines: Array<{
    lineNo: number;
    qty: string | null;
    uom: string | null;
    chosenSku: string | null;
    top3Skus: string[];
    stage: string | null;
    confidence: number;
  }>;
  costUsd: number;
  latencyMs: number;
}

export interface EvalReport {
  totalCases: number;
  totalLines: number;
  intentAccuracy: number;
  customerAccuracy: number;
  lineRecall: number;
  skuAccuracy: number;
  top3Recall: number;
  greenBandPrecision: number;
  totalCostUsd: number;
  avgLatencyMs: number;
  failures: Array<{ caseId: string; lineNo: number; expected: string | null; actual: string | null; stage: string | null }>;
}

export function scoreEvalSuite(cases: Array<{ expected: EvalCaseExpected; actual: EvalCaseActual }>): EvalReport {
  let intentCorrect = 0;
  let customerCorrect = 0;
  let totalExpectedLines = 0;
  let matchedExtractedLines = 0;
  let skuCorrect = 0;
  let top3Correct = 0;
  let greenTotal = 0;
  let greenCorrect = 0;
  let totalCostUsd = 0;
  let totalLatencyMs = 0;
  const failures: EvalReport['failures'] = [];

  for (const { expected, actual } of cases) {
    if (expected.intents.includes(actual.intent)) intentCorrect++;
    if (expected.customerErpId === actual.customerErpId) customerCorrect++;
    totalCostUsd += actual.costUsd;
    totalLatencyMs += actual.latencyMs;

    for (const expLine of expected.lines) {
      totalExpectedLines++;
      const actLine = actual.lines.find((l) => l.lineNo === expLine.lineNo);
      if (!actLine) {
        failures.push({
          caseId: expected.caseId,
          lineNo: expLine.lineNo,
          expected: expLine.expectedSku,
          actual: null,
          stage: null,
        });
        continue;
      }
      matchedExtractedLines++;
      const acceptedSet = new Set([expLine.expectedSku, ...expLine.acceptableSkus].filter(Boolean));
      const isHit = actLine.chosenSku !== null && acceptedSet.has(actLine.chosenSku);
      if (isHit) skuCorrect++;
      else {
        failures.push({
          caseId: expected.caseId,
          lineNo: expLine.lineNo,
          expected: expLine.expectedSku,
          actual: actLine.chosenSku,
          stage: actLine.stage,
        });
      }
      if (actLine.top3Skus.some((s) => acceptedSet.has(s))) top3Correct++;
      if (actLine.confidence >= 0.85) {
        greenTotal++;
        if (isHit) greenCorrect++;
      }
    }
  }

  const n = cases.length || 1;
  const l = totalExpectedLines || 1;
  return {
    totalCases: cases.length,
    totalLines: totalExpectedLines,
    intentAccuracy: Number((intentCorrect / n).toFixed(4)),
    customerAccuracy: Number((customerCorrect / n).toFixed(4)),
    lineRecall: Number((matchedExtractedLines / l).toFixed(4)),
    skuAccuracy: Number((skuCorrect / l).toFixed(4)),
    top3Recall: Number((top3Correct / l).toFixed(4)),
    greenBandPrecision: greenTotal > 0 ? Number((greenCorrect / greenTotal).toFixed(4)) : 1,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    avgLatencyMs: Math.round(totalLatencyMs / n),
    failures,
  };
}

export function loadGoldenCases(goldenDir: string): EvalCaseExpected[] {
  if (!fs.existsSync(goldenDir)) return [];
  const entries = fs.readdirSync(goldenDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  const out: EvalCaseExpected[] = [];
  for (const e of entries) {
    const expPath = path.join(goldenDir, e.name, 'expected.json');
    if (fs.existsSync(expPath)) {
      out.push(JSON.parse(fs.readFileSync(expPath, 'utf8')) as EvalCaseExpected);
    }
  }
  return out;
}

