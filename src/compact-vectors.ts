// Merge the many small fragments that incremental embedding leaves behind.
// Uncompacted, searches were ~10x slower (2,977 fragments, 2026-12-03).
// Versions younger than a day are kept, so a search in flight never loses its files.
import { openVectorDb, TABLE_NAME } from "./lib/vectors.js";

const db = await openVectorDb();
if (!(await db.tableNames()).includes(TABLE_NAME)) {
  console.log("No vector table yet; nothing to compact.");
  process.exit(0);
}
const table = await db.openTable(TABLE_NAME);
const before = await table.countRows();
const stats = await table.optimize({
  cleanupOlderThan: new Date(Date.now() - 24 * 60 * 60 * 1000),
});
const after = await table.countRows();
if (after !== before) throw new Error(`row count changed: ${before} -> ${after}`);
console.log(
  `Compacted: ${stats.compaction.fragmentsRemoved} fragments -> ${stats.compaction.fragmentsAdded}; ${after} rows; old versions removed: ${stats.prune.oldVersionsRemoved}`
);
