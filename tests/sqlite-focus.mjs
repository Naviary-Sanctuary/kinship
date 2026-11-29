import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { Kinship } from '@naviary-sanctuary/kinship';

const db = new DatabaseSync(':memory:');
try {
  db.exec(`
    CREATE TABLE parrot (id TEXT PRIMARY KEY, fatherId TEXT, motherId TEXT);
    CREATE INDEX parrot_father ON parrot(fatherId);
    CREATE INDEX parrot_mother ON parrot(motherId);
    INSERT INTO parrot VALUES ('target','father','mother'), ('father','grandfather',NULL),
      ('mother',NULL,NULL), ('grandfather',NULL,NULL), ('partner',NULL,NULL),
      ('child1','target','partner'), ('child2','target','partner'),
      ('another-family','cycle',NULL), ('cycle','another-family',NULL);
  `);
  let statements = 0;
  let rowsRead = 0;
  const source = {
    getByIds(ids) {
      const slots = ids.map(() => '?').join(',');
      const rows = db.prepare(`SELECT id,fatherId,motherId FROM parrot WHERE id IN (${slots})`).all(...ids);
      statements++;
      rowsRead += rows.length;
      return rows;
    },
    getChildren(ids, limit) {
      const slots = ids.map(() => '?').join(',');
      const rows = db
        .prepare(`SELECT id,fatherId,motherId FROM parrot
        WHERE fatherId IN (${slots}) OR motherId IN (${slots}) LIMIT ?`)
        .all(...ids, ...ids, limit);
      statements++;
      rowsRead += rows.length;
      return rows;
    },
  };
  const options = { id: 'target', depth: 1 };
  const before = await Kinship.focus(source, options);
  assert.equal(before.ok, true);
  assert.deepEqual(before.scope.boundaryParents, [
    { individualId: 'father', field: 'fatherId', parentId: 'grandfather' },
  ]);
  assert.deepEqual(
    before.graph.nodes.filter((node) => node.kind === 'individual').map((node) => node.individualId),
    ['child1', 'child2', 'father', 'mother', 'partner', 'target'],
  );
  assert.deepEqual(before.issues, []);
  const baseline = { statements, rowsRead };
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 100000)
    INSERT INTO parrot(id) SELECT printf('unrelated-%06d',i) FROM n;
    ANALYZE;`);
  const plan = db
    .prepare('EXPLAIN QUERY PLAN SELECT id,fatherId,motherId FROM parrot WHERE fatherId=? OR motherId=? LIMIT ?')
    .all('target', 'target', 10)
    .map((step) => step.detail)
    .join('\n');
  assert.match(plan, /USING INDEX parrot_father/);
  assert.match(plan, /USING INDEX parrot_mother/);
  const timings = [];
  for (let sample = 0; sample < 31; sample++) {
    statements = 0;
    rowsRead = 0;
    const start = performance.now();
    const result = await Kinship.focus(source, options);
    timings.push(performance.now() - start);
    assert.deepEqual(result, before);
    assert.deepEqual({ statements, rowsRead }, baseline);
  }
  timings.sort((left, right) => left - right);
  process.stdout.write(
    JSON.stringify({
      storage: 'SQLite :memory:',
      registryRows: 100009,
      samples: timings.length,
      ...baseline,
      medianMs: timings[15],
      p95Ms: timings[29],
      indexes: ['parrot_father', 'parrot_mother'],
    }) + '\n',
  );
} finally {
  db.close();
}
