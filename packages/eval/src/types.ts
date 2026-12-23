export interface EvalCaseExpected {
  caseId: string;
  tenantFixture: string;
  intents: string[];
  customerErpId: string | null;
  header: {
    shipTo: string | null;
    requestedDate: string | null;
    buyerReference: string | null;
  };
  lines: Array<{
    lineNo: number;
    qty: string | null;
    uom: string | null;
    expectedSku: string | null;
    acceptableSkus: string[];
  }>;
  tags: string[];
}

