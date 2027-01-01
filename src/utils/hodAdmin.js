import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { designateOfficialHod, inspectHodAccounts } from '../services/officialHodService.js';

dotenv.config();

/**
 * Operator CLI for the single-HOD architecture.
 *
 *   npm run hod:inspect                                   read-only report of every HOD account
 *   npm run hod:designate -- --email <hod@college.edu>    DRY RUN: shows exactly what would change
 *   npm run hod:designate -- --email <...> --apply        designate the official HOD (non-destructive)
 *   ... --apply --deactivate-others --confirm-deactivate  ALSO deactivate the other HOD accounts
 *
 * Nothing is ever deleted or merged. See docs/V33_RELEASE_NOTES.md.
 */
const [command, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(`--${name}`);
const option = (name) => { const index = rest.indexOf(`--${name}`); return index >= 0 ? rest[index + 1] : undefined; };

function usage() {
  console.log('Usage:\n  node src/utils/hodAdmin.js inspect\n  node src/utils/hodAdmin.js designate --email <address> [--apply] [--deactivate-others --confirm-deactivate]');
  process.exitCode = 1;
}

async function main() {
  if (!['inspect', 'designate'].includes(command)) return usage();
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set (check your .env).');
  await mongoose.connect(process.env.MONGO_URI);
  try {
    if (command === 'inspect') {
      const report = await inspectHodAccounts();
      console.log(`Official HOD resolution: ${report.source} (${report.activeCount} active HOD account(s))`);
      for (const account of report.accounts) {
        console.log(`- ${account.email || account._id}  name="${account.name}"  employeeId=${account.employeeId || '-'}  active=${account.isActive}  official=${account.isOfficial}  created=${new Date(account.createdAt).toISOString()}  conversations=${account.conversations}  messagesSent=${account.messagesSent}`);
      }
      if (!report.official) console.log('\nNo official HOD can be determined, so HOD messaging is disabled. Choose one account and run:\n  npm run hod:designate -- --email <address>            (dry run)\n  npm run hod:designate -- --email <address> --apply');
      return undefined;
    }
    const result = await designateOfficialHod({ email: option('email'), apply: flag('apply'), deactivateOthers: flag('deactivate-others'), confirmDeactivate: flag('confirm-deactivate') });
    console.log(result.applied ? 'APPLIED:' : 'DRY RUN (nothing was changed; add --apply to perform it):');
    console.log(JSON.stringify(result, null, 2));
    return undefined;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => { console.error(`[hod] ${error.message}`); process.exitCode = 1; });
