// Provision BAS API credentials for the vendor platform so vendor pricing
// and Open Dispatch quote from the generic BAS price book.
//
// Run ON the server from the BAS app root (needs its pg + argon2 modules):
//   cd ~/var/www/bas-backend-staging/apps/api   # or bas-backend for prod
//   node /path/to/provision-bas-vendor-credentials.mjs \
//     <basRoot> <vendorRoot> <basBaseUrl> <test|live>
//
// Examples:
//   Sandbox:    ... ~/var/www/bas-backend-staging ~/var/www/vendor-server-staging http://127.0.0.1:3220 test
//   Production: ... ~/var/www/bas-backend ~/var/www/vendor-server-production http://127.0.0.1:3200 live
//
// Creates/updates the "pepsa-vendor-platform" BAS business (APPROVED, API
// access ENABLED), issues a fresh ApiKey (previous vendor-platform keys are
// revoked), writes BAS_API_URL/BAS_API_KEY/BAS_API_SECRET into the vendor
// shared/.env without printing secrets, then restart vendor-api:
//   pm2 restart pepsa-vendor-api-staging --update-env   (or pepsa-vendor-api)
import fs from 'node:fs';
import crypto from 'node:crypto';
import argon2 from 'argon2';
import pg from 'pg';

const [basRoot, vendorRoot, baseUrl, stage] = process.argv.slice(2);
if (!basRoot || !vendorRoot || !baseUrl || !['test', 'live'].includes(stage)) {
  console.error('usage: provision-bas-vendor-credentials.mjs <basRoot> <vendorRoot> <basBaseUrl> <test|live>');
  process.exit(2);
}
const envText = fs.readFileSync(`${basRoot}/shared/.env`, 'utf8');
const dbUrl = envText.match(/^DATABASE_URL=(.*)$/m)[1].replace(/^"|"$/g, '');
const client = new pg.Client({ connectionString: dbUrl });
await client.connect();
try {
  const email = 'vendor-platform@pepsa.co';
  let { rows } = await client.query('select id from "Business" where email=$1', [email]);
  let businessId = rows[0]?.id;
  if (!businessId) {
    ({ rows } = await client.query(
      `insert into "Business" (id,name,email,status,"apiAccessStatus","createdAt","updatedAt")
       values (gen_random_uuid(),$1,$2,'APPROVED','ENABLED',now(),now()) returning id`,
      ['Pepsa Vendor Platform', email],
    ));
    businessId = rows[0].id;
  } else {
    await client.query(
      `update "Business" set status='APPROVED',"apiAccessStatus"='ENABLED',"updatedAt"=now() where id=$1`,
      [businessId],
    );
  }
  const publicKey = `pk_${stage}_${crypto.randomBytes(24).toString('base64url')}`;
  const secretKey = `sk_${stage}_${crypto.randomBytes(48).toString('base64url')}`;
  await client.query(
    `update "ApiKey" set status='REVOKED',"revokedAt"=now() where "businessId"=$1 and status='ACTIVE'`,
    [businessId],
  );
  await client.query(
    `insert into "ApiKey" (id,"businessId","publicKey","secretHash",status,"secretDeliveredAt","createdAt")
     values (gen_random_uuid(),$1,$2,$3,'ACTIVE',now(),now())`,
    [businessId, publicKey, await argon2.hash(secretKey, { type: argon2.argon2id })],
  );
  const envPath = `${vendorRoot}/shared/.env`;
  let vendorEnv = fs.readFileSync(envPath, 'utf8');
  const set = (key, value) => {
    vendorEnv = new RegExp(`^${key}=.*$`, 'm').test(vendorEnv)
      ? vendorEnv.replace(new RegExp(`^${key}=.*$`, 'm'), `${key}=${value}`)
      : `${vendorEnv.replace(/\n?$/, '\n')}${key}=${value}\n`;
  };
  set('BAS_API_URL', baseUrl);
  set('BAS_API_KEY', publicKey);
  set('BAS_API_SECRET', secretKey);
  fs.writeFileSync(envPath, vendorEnv);
  console.log(`provisioned vendor platform business ${businessId}, key ${publicKey.slice(0, 12)}...`);
} finally {
  await client.end();
}
