// Central registration point for all built-in mod adapters.
import { ae2Adapter } from './adapters/ae2.js';
import { genericModAdapter } from './adapters/generic.js';
import { ic2Adapter } from './adapters/ic2.js';
import {
  botaniaAdapter,
  storageDrawersAdapter,
  thaumcraftAdapter,
  tinkersAdapter,
} from './adapters/magic-storage.js';
import { mekanismAdapter } from './adapters/mekanism.js';
import { thermalAdapter } from './adapters/thermal.js';
import { ModAdapterRegistry } from './registry.js';

export * from './codec.js';
export * from './registry.js';
export * from './types.js';
export { templateAdapterExample as modAdapterTemplate } from './adapters/_template.js';

export const modAdapters = new ModAdapterRegistry()
  .register(mekanismAdapter)
  .register(thermalAdapter)
  .register(ic2Adapter)
  .register(ae2Adapter)
  .register(botaniaAdapter)
  .register(thaumcraftAdapter)
  .register(storageDrawersAdapter)
  .register(tinkersAdapter)
  .register(genericModAdapter);
