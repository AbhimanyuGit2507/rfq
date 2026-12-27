import { electrical } from './electrical';
import { fasteners } from './fasteners';
import { pipe } from './pipe';

export const TRADES = [fasteners, pipe, electrical] as const;
export { electrical, fasteners, pipe };
