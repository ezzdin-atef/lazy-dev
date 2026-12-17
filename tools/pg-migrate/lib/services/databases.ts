import { loginDatabase, withConnection, type DbServer } from './connection.ts';

export interface DatabaseInfo {
  name: string;
  owner: string;
  encoding: string;
  /** e.g. "8 MB"; null when this login may not connect to it. */
  size: string | null;
  /** Size in bytes, for totals; 0 when unknown. */
  bytes: number;
  canConnect: boolean;
}

/** Every database on the server except the templates, by name. */
export async function listDatabases(server: DbServer): Promise<DatabaseInfo[]> {
  return withConnection(server, loginDatabase(server), async (client) => {
    const { rows } = await client.query<Omit<DatabaseInfo, 'bytes'> & { bytes: string | null }>(
      `select datname as name, pg_get_userbyid(datdba) as owner, pg_encoding_to_char(encoding) as encoding,
              has_database_privilege(datname, 'CONNECT') and datallowconn as "canConnect",
              case when has_database_privilege(datname, 'CONNECT') then pg_database_size(datname)::text end as bytes,
              case when has_database_privilege(datname, 'CONNECT') then pg_size_pretty(pg_database_size(datname)) end as size
       from pg_database where not datistemplate order by 1`,
    );
    return rows.map((r) => ({ ...r, bytes: Number(r.bytes ?? 0) }));
  });
}
