#!/usr/bin/env node
/**
 * Dump current database schema for comparison
 * Used to verify migrations are reversible and idempotent
 */

import 'dotenv/config';
import { writeFileSync } from 'fs';
import { getPool, closePool, isDbConfigured } from '../dist/db/client.js';

async function dumpSchema() {
  if (!isDbConfigured()) {
    console.error('❌ DATABASE_URL is not set');
    process.exit(1);
  }

  const pool = getPool();

  try {
    const outputFile = process.argv[2] || '.schema-dump.sql';
    console.log(`📊 Dumping schema to ${outputFile}...`);

    const tablesResult = await pool.query(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public'
      AND table_type = 'BASE TABLE'
      AND table_name != 'schema_migrations'
      ORDER BY table_name
    `);
    const tables = tablesResult.rows.map((r) => r.table_name);
    console.log(`Found ${tables.length} tables to dump`);

    let schema = '-- Generated schema dump for migration testing\n';
    schema += `-- Generated at: ${new Date().toISOString()}\n\n`;

    for (const table of tables) {
      const columnsResult = await pool.query(
        `SELECT column_name, data_type, udt_name, character_maximum_length,
                numeric_precision, numeric_scale, is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1
         ORDER BY ordinal_position`,
        [table]
      );

      const columnDefs = columnsResult.rows.map((column) => {
        let type = column.data_type;
        if (type === 'character varying' && column.character_maximum_length) {
          type = `character varying(${column.character_maximum_length})`;
        } else if (type === 'numeric' && column.numeric_precision) {
          type = `numeric(${column.numeric_precision},${column.numeric_scale})`;
        } else if (type === 'USER-DEFINED') {
          type = column.udt_name;
        }
        let definition = `    ${column.column_name} ${type}`;
        if (column.is_nullable === 'NO') definition += ' NOT NULL';
        if (column.column_default) definition += ` DEFAULT ${column.column_default}`;
        return definition;
      });

      schema += `CREATE TABLE ${table} (\n${columnDefs.join(',\n')}\n);\n\n`;
    }

    const constraintsResult = await pool.query(`
      SELECT conrelid::regclass::text AS table_name, conname,
             pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE connamespace = 'public'::regnamespace
      AND conrelid::regclass::text != 'schema_migrations'
      ORDER BY table_name, conname
    `);
    if (constraintsResult.rows.length > 0) {
      schema += '-- Constraints\n';
      for (const row of constraintsResult.rows) {
        schema += `ALTER TABLE ${row.table_name} ADD CONSTRAINT ${row.conname} ${row.definition};\n`;
      }
      schema += '\n';
    }

    const indexResult = await pool.query(`
      SELECT tablename, indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = 'public'
      AND tablename != 'schema_migrations'
      ORDER BY tablename, indexname
    `);
    if (indexResult.rows.length > 0) {
      schema += '-- Indexes\n';
      for (const row of indexResult.rows) {
        schema += `${row.indexdef};\n`;
      }
      schema += '\n';
    }

    writeFileSync(outputFile, schema);
    console.log(`✅ Schema dumped to ${outputFile}`);
    process.exit(0);
  } catch (error) {
    console.error('❌ Failed to dump schema:', error.message);
    process.exit(1);
  } finally {
    await closePool();
  }
}

dumpSchema();
