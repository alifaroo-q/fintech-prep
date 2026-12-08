export const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://ledger:ledger@127.0.0.1:54329/ledger';

export function appDatabaseUrl(baseUrl = DATABASE_URL): string {
  const url = new URL(baseUrl);
  url.username = 'ledger_app';
  url.password = 'ledger_app';
  return url.toString();
}
