export { repoRoot } from './env.js';
export { LocalKek, newDek, encrypt, decrypt, keyVersionOf, lookupHash } from './crypto.js';
export { createPool, TenantStore } from './db.js';
export { embed, EMBED_DIM, toVector } from './embed.js';
export { GATES, STAGES, STAGE_REQUIRES, gateStatus, recordApproval, mappingDigest, loadMappings, audit } from './gates.js';
export { Sandbox, MAX_FILE_BYTES } from './sandbox.js';
export { catalogFor, baseCatalog } from './templates.js';
