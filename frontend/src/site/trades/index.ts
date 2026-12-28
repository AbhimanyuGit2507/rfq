import { ANY, LIKE_THIS, STOPPED } from './any';
import { electrical } from './electrical';
import { fasteners } from './fasteners';
import { pipe } from './pipe';

export const TRADES = [fasteners, pipe, electrical] as const;
export { ANY, LIKE_THIS, STOPPED, electrical, fasteners, pipe };
