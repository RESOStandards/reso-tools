/**
 * A state store held only in memory: for tests, for a dry run, and for a replication that does not need to resume.
 */

import { createStateCore } from './state-core.js';
import type { StateStore, StoreOp } from './types.js';

export const createMemoryStore = (): StateStore => {
  const core = createStateCore();
  const commit = async (ops: ReadonlyArray<StoreOp>): Promise<void> => {
    core.apply(ops);
    core.tidy();
  };
  return { ...core.reads, commit, snapshot: async () => undefined, close: async () => undefined };
};
