/**
 * World-state errors carry a code the caller branches on, never a sentence fed back to the model.
 */
export type WorldFactErrorCode =
  | 'WORLD_PREDICATE_DUPLICATE'
  | 'WORLD_PREDICATE_UNREGISTERED'
  | 'WORLD_ENTITY_KIND_MISMATCH'
  | 'WORLD_MISSING_WORKSPACE'
  | 'WORLD_CURSOR_INVALID';

export class WorldFactError extends Error {
  constructor(readonly code: WorldFactErrorCode, message: string) {
    super(message);
    this.name = 'WorldFactError';
  }
}
