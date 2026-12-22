#!/usr/bin/env node
// Isolated process fixture: never opens a network connection.
import { execFileSync } from 'node:child_process';
const argv = process.argv.slice(2);
let credentialSupplied = false;
if (process.env.SSH_ASKPASS_REQUIRE === 'force') {
  const secret = execFileSync(process.env.SSH_ASKPASS, ["tester@example.test's password:"], { encoding: 'utf8' });
  credentialSupplied = secret === 'fixture-only-credential\n';
}
process.stdout.write(JSON.stringify({ argv, credentialSupplied }));
