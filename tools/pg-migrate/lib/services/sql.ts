/** "name", safe to put in a statement. */
export const quoteName = (name: string): string => `"${name.replace(/"/g, '""')}"`;
/** 'text', safe to put in a statement. */
export const quoteLiteral = (text: string): string => `'${text.replace(/'/g, "''")}'`;
/** "schema"."name" */
export const qualifiedName = (schema: string, name: string): string => `${quoteName(schema)}.${quoteName(name)}`;
