import { sql, type Kysely } from 'kysely';

/**
 * MySQL twin of `../20261223120000_schema_version_reads.ts`. MySQL commits each DDL statement on its own, so
 * every statement is guarded (`if not exists`, `insert ignore`) and running `up` again finishes the work.
 * The foreign key uses the site index, so MySQL adds no index of its own for it.
 */
const UUID = sql.raw('char(36) character set ascii collate ascii_general_ci');

export const up = async (db: Kysely<unknown>): Promise<void> => {
  await sql`
    create table if not exists \`schema_version_reads\` (
      \`day\` date not null,
      \`site_id\` ${UUID} not null,
      \`principal_key\` varchar(255) not null,
      \`schema_version\` int not null,
      \`reads\` bigint not null default 0,
      \`last_read_at\` datetime(6) not null,
      constraint \`schema_version_reads_pkey\` primary key (\`day\`, \`site_id\`, \`principal_key\`, \`schema_version\`),
      index \`schema_version_reads_site_idx\` (\`site_id\`, \`schema_version\`),
      constraint \`schema_version_reads_site_fk\` foreign key (\`site_id\`)
        references \`sites\` (\`id\`) on delete cascade
    )
  `.execute(db);
  await sql`
    insert ignore into \`schema_version_reads\`
      (\`day\`, \`site_id\`, \`principal_key\`, \`schema_version\`, \`reads\`, \`last_read_at\`)
    select \`day\`, \`site_id\`, \`principal_key\`, \`last_schema_version\`, 1, \`last_read_at\`
    from \`token_reads\`
    where \`last_schema_version\` is not null
  `.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`drop table if exists \`schema_version_reads\``.execute(db);
};
