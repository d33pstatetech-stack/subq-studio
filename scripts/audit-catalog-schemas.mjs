// Read-only: uses the same provider adapters and schema normalization as sync.
// Load provider credentials in the environment; never put keys on the command line.
import { getProvider, PROVIDER_IDS } from '../src/lib/providers.js';
import { validateParams } from '../src/lib/params.js';

const requested = process.argv[2];
if (requested && !PROVIDER_IDS.includes(requested)) {
  console.error(`Usage: node scripts/audit-catalog-schemas.mjs [${PROVIDER_IDS.join('|')}]`);
  process.exit(2);
}

for (const id of requested ? [requested] : PROVIDER_IDS) {
  const provider = getProvider(id);
  try {
    const result = await provider.syncCatalog(process.env);
    if (!result.ok) throw new Error(result.error);
    const rows = provider.normalizeCatalog(result);
    const withoutSchema = rows.filter((row) => !Object.keys(row.schema || {}).length);
    const specs = rows.flatMap((row) => Object.values(row.schema || {}));
    const defaultsToReview = rows.flatMap((row) => {
      const defaults = row.defaults || {};
      const errors = validateParams(defaults, row.schema);
      const fields = Object.keys(errors).filter((name) => Object.hasOwn(defaults, name));
      return fields.length ? [{ model: row.id, fields }] : [];
    });
    console.log(JSON.stringify({
      provider: id,
      scanned: result.scanned ?? rows.length,
      catalog: rows.length,
      withSchema: rows.length - withoutSchema.length,
      withoutSchema: withoutSchema.map((row) => row.id),
      truncated: !!result.truncated,
      topLevelControls: specs.length,
      choiceFields: specs.filter((spec) => spec.options?.length || spec.items?.options?.length).length,
      decimalFields: specs.filter((spec) => spec.type === 'number' && !spec.integer).length,
      modelsWithInvalidDefaults: defaultsToReview.length,
      defaultsToReview,
    }, null, 2));
  } catch (error) {
    console.error(`${id}: ${error.message}`);
    process.exitCode = 1;
  }
}
