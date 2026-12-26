/** How many rows of a list to show. The screen asks for more when somebody wants to see further. */
export const pageLimit = (raw: string | undefined, usual: number): number => Math.min(500, Math.max(1, Math.trunc(Number(raw)) || usual));

/** Lists read one row more than they show, which says whether there is more. */
export const page = <T>(rows: T[], limit: number): { items: T[]; hasMore: boolean } => ({ items: rows.slice(0, limit), hasMore: rows.length > limit });
