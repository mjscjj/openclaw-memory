import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';

const name = process.argv.slice(2).join(' ').trim() || `scheme-b-${new Date().toISOString().slice(0, 10)}`;
const pool = mysql.createPool({
  host: process.env.MYSQL_HOST || '127.0.0.1',
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER || 'root',
  password: process.env.MYSQL_PASSWORD || '',
  database: process.env.MYSQL_DATABASE || 'mem9_scheme_b',
  waitForConnections: true,
  connectionLimit: 2,
  charset: 'utf8mb4',
});

const id = randomUUID();
await pool.query(
  'INSERT INTO mem9_tenants (id, name, status) VALUES (?, ?, ?)',
  [id, name, 'active'],
);
console.log(JSON.stringify({ id, name, status: 'active' }, null, 2));
await pool.end();
