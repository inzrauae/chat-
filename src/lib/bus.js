import { EventEmitter } from 'node:events';
/** In-process domain event bus. Realtime, webhooks and automations subscribe here. */
export const bus = new EventEmitter();
bus.setMaxListeners(50);
