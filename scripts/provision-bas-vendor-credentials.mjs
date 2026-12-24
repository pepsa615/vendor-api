// Vendor pricing + Open Dispatch quote from the generic BAS price book using
// the SAME BAS credentials as customer (owner direction 2026-12-24: Open
// Dispatch is Pepsa's own flow through BAS; no separate vendor BAS business).
//
// Run ON the server:
//   node provision-bas-vendor-credentials.mjs <customerRoot> <vendorRoot>
// Sandbox:    node ... ~/var/www/customer-backend-staging ~/var/www/vendor-server-staging
// Production: node ... ~/var/www/customer-backend-production ~/var/www/vendor-server-production
// Copies DISPATCH_API_BASE_URL/KEY/SECRET_KEY -> BAS_API_URL/KEY/SECRET in
// vendor shared/.env without printing secrets. Then restart vendor-api:
//   pm2 restart pepsa-vendor-api-staging --update-env  (or pepsa-vendor-api)
import fs from 'node:fs';

const [customerRoot, vendorRoot] = process.argv.slice(2);
if (!customerRoot || !vendorRoot) {
  console.error('usage: provision-bas-vendor-credentials.mjs <customerRoot> <vendorRoot>');
  process.exit(2);
}
const customerEnv = fs.readFileSync(`${customerRoot}/shared/.env`, 'utf8');
const get = (key) => {
  const match = customerEnv.match(new RegExp(`^${key}=(.*)$`, 'm'));
  return match ? match[1].trim().replace(/^"|"$/g, '') : undefined;
};
const values = {
  BAS_API_URL: get('DISPATCH_API_BASE_URL'),
  BAS_API_KEY: get('DISPATCH_API_KEY'),
  BAS_API_SECRET: get('DISPATCH_API_SECRET_KEY'),
};
for (const [key, value] of Object.entries(values))
  if (!value) {
    console.error(`customer env is missing the source for ${key}`);
    process.exit(2);
  }
const envPath = `${vendorRoot}/shared/.env`;
let vendorEnv = fs.readFileSync(envPath, 'utf8');
for (const [key, value] of Object.entries(values)) {
  vendorEnv = new RegExp(`^${key}=.*$`, 'm').test(vendorEnv)
    ? vendorEnv.replace(new RegExp(`^${key}=.*$`, 'm'), `${key}=${value}`)
    : `${vendorEnv.replace(/\n?$/, '\n')}${key}=${value}\n`;
}
fs.writeFileSync(envPath, vendorEnv);
console.log('vendor BAS credentials copied from customer env (values not printed)');
