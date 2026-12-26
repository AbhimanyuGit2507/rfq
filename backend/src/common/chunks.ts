/** Rows to save in one statement. More of them would pass what the database takes at once. */
const SAVE_ROWS = 2_000;

export const chunks = <T>(all: readonly T[], size = SAVE_ROWS): T[][] =>
  Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));
