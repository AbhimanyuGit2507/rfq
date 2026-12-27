/** What the server says after a document was sent to the ERP. */
export interface ErpWriteResult {
  status: string;
  erp_reference?: string | null;
  /** What the ERP saved differently from what was approved. */
  differences?: string[];
  file_name?: string;
  csv?: string;
}

const DOC: Record<string, string> = { ESTIMATE: 'Estimate', SALES_ORDER: 'Sales order', PROPOSAL: 'Proposal' };
export const docName = (type: string) => DOC[type] ?? type.toLowerCase().replaceAll('_', ' ');

/** Saves the file when there is no ERP connected, and says plainly what happened. */
export function finishErpWrite(doc: string, res: ErpWriteResult): { kind: 'success' | 'info' | 'error'; message: string } {
  if (res.status === 'EXPORTED' && res.csv !== undefined) {
    const url = URL.createObjectURL(new Blob([res.csv], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = res.file_name ?? 'export.csv';
    a.click();
    URL.revokeObjectURL(url);
    return { kind: 'info', message: `No ERP is connected, so the ${doc.toLowerCase()} was saved as a CSV file. Nothing was written to an ERP.` };
  }
  if (res.status === 'SUCCESS' && res.differences?.length) {
    return { kind: 'error', message: `${doc} ${res.erp_reference ?? ''} is in the ERP, but check it there. ${res.differences.join('. ')}.`.replace('  ', ' ') };
  }
  if (res.status === 'SUCCESS') {
    return { kind: 'success', message: `${doc} ${res.erp_reference ?? ''} is in the ERP`.replace('  ', ' ') };
  }
  if (res.status === 'NEEDS_REVIEW') {
    return { kind: 'error', message: `The ERP did not confirm the ${doc.toLowerCase()}. Check for ${res.erp_reference ?? 'it'} there; sending again looks it up first.` };
  }
  return { kind: 'info', message: `${doc}: ${res.status.toLowerCase().replaceAll('_', ' ')}` };
}
