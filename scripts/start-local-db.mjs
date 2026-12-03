import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, '..');

dotenv.config({ path: path.join(serverRoot, '.env') });

if (process.platform === 'win32') {
  const psScript = path.join(__dirname, 'start-local-db.ps1');
  const result = spawnSync(
    'powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript],
    { stdio: 'inherit' },
  );
  process.exit(result.status ?? 1);
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3307;
const DEFAULT_DB = 'ca_proflow';

function checkTcp(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(ok);
      }
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function findBinary(name, extraPaths = []) {
  const which = spawnSync('which', [name], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) {
    return which.stdout.trim().split('\n')[0];
  }
  for (const candidate of extraPaths) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  // If DATABASE_URL points to a custom server (not 127.0.0.1:3307), skip starting local mysqld.
  if (process.env.DATABASE_URL) {
    try {
      const parsed = new URL(process.env.DATABASE_URL);
      const urlPort = Number(parsed.port || 3306);
      const isDefaultLocal =
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
        urlPort === DEFAULT_PORT;
      if (!isDefaultLocal) {
        const reachable = await checkTcp(parsed.hostname, urlPort, 1000);
        if (!reachable) {
          throw new Error(
            `Custom DATABASE_URL target ${parsed.hostname}:${urlPort} is not reachable.`,
          );
        }
        console.log(`Using configured MySQL at ${parsed.hostname}:${urlPort}.`);
        return;
      }
    } catch (err) {
      if (err instanceof TypeError) {
        // Ignore malformed URL here; Prisma will surface a clear error.
      } else {
        throw err;
      }
    }
  }

  const mysqld = findBinary('mysqld', [
    '/usr/sbin/mysqld',
    '/usr/local/sbin/mysqld',
    '/opt/homebrew/bin/mysqld',
  ]);
  const mysqlClient = findBinary('mysql', [
    '/usr/bin/mysql',
    '/usr/local/bin/mysql',
    '/opt/homebrew/bin/mysql',
  ]);

  if (!mysqld || !mysqlClient) {
    throw new Error(
      'MySQL Server (mysqld) and client (mysql) were not found. Install MySQL 8 or set DATABASE_URL in .env to an existing MySQL server.',
    );
  }

  // On Ubuntu/Debian, AppArmor restricts /usr/sbin/mysqld to /tmp and /var/lib/mysql.
  const useTmpDir =
    process.platform === 'linux' &&
    mysqld === '/usr/sbin/mysqld' &&
    fs.existsSync('/etc/apparmor.d/usr.sbin.mysqld');

  const mysqlData = useTmpDir
    ? '/tmp/ca-proflow-mysql-data'
    : path.join(serverRoot, 'mysql_data');
  const logPath = useTmpDir
    ? '/tmp/ca-proflow-mysql-local.log'
    : path.join(serverRoot, 'mysql-local.log');
  const pidPath = useTmpDir
    ? '/tmp/ca-proflow-mysql-local.pid'
    : path.join(serverRoot, 'mysql-local.pid');
  const socketPath = useTmpDir
    ? '/tmp/ca-proflow-mysql.sock'
    : path.join(mysqlData, 'mysql.sock');

  if (!fs.existsSync(path.join(mysqlData, 'auto.cnf'))) {
    fs.mkdirSync(mysqlData, { recursive: true });
    const existing = fs.readdirSync(mysqlData);
    if (existing.length > 0) {
      throw new Error(`The local MySQL data directory is not initialized: ${mysqlData}`);
    }
    const init = spawnSync(
      mysqld,
      ['--no-defaults', '--initialize-insecure', `--datadir=${mysqlData}`],
      { stdio: 'inherit' },
    );
    if (init.status !== 0) {
      throw new Error(`Could not initialize the local MySQL data directory at ${mysqlData}.`);
    }
  }

  const alreadyRunning = await checkTcp(DEFAULT_HOST, DEFAULT_PORT);
  if (!alreadyRunning) {
    const args = [
      '--no-defaults',
      `--datadir=${mysqlData}`,
      `--port=${DEFAULT_PORT}`,
      `--bind-address=${DEFAULT_HOST}`,
      `--socket=${socketPath}`,
      '--mysqlx=0',
      `--log-error=${logPath}`,
      `--pid-file=${pidPath}`,
    ];

    const child = spawn(mysqld, args, {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    let started = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      await sleep(500);
      if (await checkTcp(DEFAULT_HOST, DEFAULT_PORT)) {
        started = true;
        break;
      }
      if (child.exitCode !== null) {
        throw new Error(`Local MySQL stopped during startup. Check ${logPath}`);
      }
    }

    if (!started) {
      throw new Error(`Timed out waiting for local MySQL on ${DEFAULT_HOST}:${DEFAULT_PORT}. Check ${logPath}`);
    }
  }

  const createDb = spawnSync(
    mysqlClient,
    [
      '--protocol=tcp',
      `--host=${DEFAULT_HOST}`,
      `--port=${DEFAULT_PORT}`,
      '--user=root',
      `--execute=CREATE DATABASE IF NOT EXISTS ${DEFAULT_DB} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`,
    ],
    { stdio: 'inherit' },
  );

  if (createDb.status !== 0) {
    throw new Error(
      `Could not create ${DEFAULT_DB}. Check local MySQL startup and port ${DEFAULT_PORT}.`,
    );
  }

  console.log(`Local MySQL is ready at ${DEFAULT_HOST}:${DEFAULT_PORT}/${DEFAULT_DB}.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

