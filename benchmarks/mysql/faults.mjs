import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import mysql from 'mysql2/promise';

const entry = process.env.KINSHIP_PACKAGE_ENTRY;
const { Kinship } = await import(
  entry ? (entry.startsWith('file:') ? entry : pathToFileURL(entry).href) : '../../dist/index.js'
);
const uri = process.env.KINSHIP_MYSQL_URL;
assert.equal(new URL(uri).pathname, '/kinship_qualification', 'Use the isolated qualification database.');
const pool = mysql.createPool({ uri, connectionLimit: 1 });
const control = await mysql.createConnection(uri);
const outcomes = [];
try {
  for (const fault of ['deadline', 'disconnect', 'server-deadline']) {
    const connection = await pool.getConnection();
    let destroyed = false;
    let released = false;
    try {
      const [[session]] = await connection.query('SELECT CONNECTION_ID() AS id');
      assert.ok(Number.isSafeInteger(session.id) && session.id > 0);
      let submitted;
      const queryStarted = new Promise((resolve) => {
        submitted = resolve;
      });
      const options = { id: 'fault-test', depth: 0, timeoutMs: fault === 'deadline' ? 150 : 2500 };
      // Give MySQL its own stop condition even if the driver socket disappears.
      await connection.query('SET SESSION max_execution_time = ' + (fault === 'server-deadline' ? '200' : '600'));
      const start = performance.now();
      const lookup = Kinship.focus(
        {
          async getByIds(_ids, signal) {
            const close = () => {
              destroyed = true;
              connection.destroy();
            };
            signal.addEventListener('abort', close, { once: true });
            try {
              const reading = connection.query(
                'SELECT n FROM (SELECT 0 AS n UNION ALL SELECT 1) AS sample WHERE SLEEP(5) = sample.n',
              );
              submitted();
              await reading;
              return [{ id: 'fault-test' }];
            } finally {
              signal.removeEventListener('abort', close);
            }
          },
          getChildren() {
            throw new Error('Depth zero cannot read children.');
          },
        },
        options,
      );
      const rejection = assert.rejects(lookup, (error) =>
        fault === 'deadline'
          ? error.name === 'TimeoutError'
          : fault === 'server-deadline'
            ? error.code === 'ER_QUERY_TIMEOUT'
            : ['PROTOCOL_CONNECTION_LOST', 'ECONNRESET', 'ER_CONNECTION_KILLED'].includes(error.code),
      );
      await queryStarted;
      if (fault === 'disconnect') {
        // Kill only this test's own checked-out connection.
        await control.query('KILL CONNECTION ?', [session.id]);
      }
      await rejection;
      const rejectedMs = performance.now() - start;
      assert.ok(rejectedMs < 1000, `The ${fault} request remained pending for ${rejectedMs} ms`);
      if (fault === 'deadline')
        assert.ok(destroyed, 'The source must receive the deadline and release its driver connection.');
      let stillRunning = true;
      while (stillRunning && performance.now() - start < 1100) {
        const [[status]] = await control.query(
          "SELECT COUNT(*) AS active FROM information_schema.PROCESSLIST WHERE ID=? AND COMMAND='Query'",
          [session.id],
        );
        stillRunning = status.active > 0;
        if (stillRunning) await delay(10);
      }
      assert.ok(!stillRunning, 'Interrupted MySQL statement is still using the database');
      const databaseIdleMs = performance.now() - start;
      if (fault === 'server-deadline') {
        connection.release();
        released = true;
      }
      const recoveryStart = performance.now();
      const recovered = await Kinship.focus(
        {
          async getByIds(ids) {
            const [rows] = await pool.query('SELECT CAST(? AS CHAR) AS id', [ids[0]]);
            return rows;
          },
          getChildren: () => [],
        },
        { id: 'recovered', depth: 0, timeoutMs: 1000 },
      );
      assert.ok(recovered.ok);
      assert.equal(recovered.graph.nodes[0].individualId, 'recovered');
      const recoveryMs = performance.now() - recoveryStart;
      assert.ok(recoveryMs < 1000);
      outcomes.push({ fault, rejectedMs, databaseIdleMs, recoveryMs });
    } finally {
      if (!destroyed && !released) connection.release();
    }
  }
  process.stdout.write(JSON.stringify({ outcomes }) + '\n');
} finally {
  await Promise.all([pool.end(), control.end()]);
}
