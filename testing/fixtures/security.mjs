// Stands in for macOS `security` and keeps generic passwords as files in the test home.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env.HOME;
if (process.env.DOJO_TEST_ONLY !== '1' || !home)
  throw new Error('An isolated test home is required.');
const item = (account, service) => join(home, 'fixture-keychain', account, service);
const option = (args, flag) => args[args.indexOf(flag) + 1];

// Each call goes in a log that tests can show when something fails.
function run(args) {
  const code = call(args);
  writeFileSync(
    join(home, 'fixture-keychain.log'),
    JSON.stringify([args[0], option(args, '-a'), option(args, '-s'), code]) + '\n',
    {
      flag: 'a',
    },
  );
  return code;
}

function call(args) {
  const path = item(option(args, '-a'), option(args, '-s'));
  if (args[0] === 'find-generic-password') {
    if (!existsSync(path)) return 44;
    process.stdout.write(readFileSync(path, 'utf8') + '\n');
  } else if (args[0] === 'delete-generic-password') {
    if (!existsSync(path)) return 44;
    rmSync(path);
  } else if (args[0] === 'add-generic-password') {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, Buffer.from(option(args, '-X'), 'hex'));
  } else return 2;
  return 0;
}

// Sets the exit code rather than exiting, so output to a pipe is not cut off on macOS.
const args = process.argv.slice(2);
if (args[0] !== '-i') process.exitCode = run(args);
else {
  // Interactive mode reads one command per line, with quoted values. Standard input may be a
  // non-blocking pipe, which a synchronous read refuses on macOS.
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  for (const line of input.split('\n').filter(Boolean))
    process.exitCode ||= run([...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]));
}
