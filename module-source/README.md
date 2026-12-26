# Fantasy Forge — Foundry VTT v14

Current package target: Foundry VTT 14.371.

## Current prototype

- Material-first workflow: iron, steel, silver, mithril.
- Each material has its own shared 100×100 exploration grid.
- The item category is selected in advance; cell results do not change the selected category.
- Opened cells are stored in world settings and synchronized to all connected clients.
- The full hidden map and seed are kept in the active GM client's private settings.
- Players request reveals from the active GM through Foundry's User-query API.
- Revealed state is sanitized before it is sent to another client.

## Stage 3 authority and storage model

The active GM client is the authority for reveal requests. The module is a client-side Foundry package; it does not run custom server code. Full hidden results are therefore stored as client-scoped settings on the active GM, not as world settings that players could inspect. The world-scoped state contains revealed cells only.

The private grid now uses a deterministic seed and sparse manual overrides. Generated cells are calculated on demand, so a normal grid no longer stores 10,000 cell objects per material. Existing v0.2.x full-grid data is migrated to this compact format while retaining manually edited cells and the original seed.

All reveal writes are serialized on the active GM. The sender of a User-query is checked using the authenticated sender information provided by Foundry VTT v14.352+; client-provided requester IDs are not trusted. Socket messages carry only an update notice. Clients then request the sanitized state from the active GM instead of trusting cell data in a broadcast.

### Active GM handover limitation

Because the hidden seed is stored in the active GM's local client settings, another GM client cannot automatically reconstruct it after a handover unless that client already has the same private map locally. If revealed cells exist and the new active GM has no private seed, Fantasy Forge refuses to generate a replacement hidden map. This avoids silently mixing old discoveries with a new hidden grid. Restore the original GM client/private settings before continuing exploration.

## Development validation

The validation workflow checks the manifest, JavaScript syntax, grid-engine unit tests, template/style presence and ZIP packaging. Live two-client testing in Foundry is still required for final runtime verification.
