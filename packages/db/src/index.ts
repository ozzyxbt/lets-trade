export * from './memory-repository.js';
export * from './models.js';
export * from './postgres-repository.js';
export * from './repository.js';
export * from './schema.js';

export const DATABASE_PACKAGE_NAME = '@desk/db' as const;

export type DatabaseHealth = 'ready' | 'unavailable';
