#!/usr/bin/env node
// Fixture CLI for recall.test.ts's cli_help source — dependency-free (no
// commander/yargs) since testdata fixtures are never `npm install`ed, only
// copied by RepoSource. Mimics a typical Commander-style --help renderer:
// a "Commands:" section listing each subcommand, recursively.

const args = process.argv.slice(2);

function printRootHelp() {
  console.log(
    [
      'Usage: todo [command]',
      '',
      'Commands:',
      '  add <item>       Add a new task',
      '  list             List tasks',
      '  remove <id>      Remove a task',
      '',
      'Options:',
      '  -h, --help       display help for command',
    ].join('\n'),
  );
}

function printListHelp() {
  console.log(
    [
      'Usage: todo list [command]',
      '',
      'Commands:',
      '  active           List active tasks',
      '  archived         List archived tasks',
      '',
      'Options:',
      '  -h, --help       display help for command',
    ].join('\n'),
  );
}

function printLeafHelp(name) {
  console.log([`Usage: todo ${name} [options]`, '', 'Options:', '  -h, --help       display help for command'].join('\n'));
}

if (args.length === 1 && args[0] === '--help') {
  printRootHelp();
} else if (args[0] === 'list' && args[1] === '--help') {
  printListHelp();
} else if (args[0] === 'list' && args[1] === 'active' && args[2] === '--help') {
  printLeafHelp('list active');
} else if (args[0] === 'list' && args[1] === 'archived' && args[2] === '--help') {
  printLeafHelp('list archived');
} else if (args[0] === 'add' && args[1] === '--help') {
  printLeafHelp('add');
} else if (args[0] === 'remove' && args[1] === '--help') {
  printLeafHelp('remove');
} else {
  printRootHelp();
}
