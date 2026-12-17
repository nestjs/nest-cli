import { Command } from 'commander';

/**
 * Returns the flags (and their values) that commander.js did not consume.
 *
 * @param cli The command being run (the subcommand passed to `.action()`).
 * Only its own options and those of its ancestors count as consumed: other
 * subcommands reuse the same short flags (`-p`, `-c`, `-d`) for different
 * options.
 */
export function getRemainingFlags(cli: Command) {
  // Commander records `rawArgs` on the root command only.
  const commands: Command[] = [];
  for (let cmd: Command | null = cli; cmd; cmd = cmd.parent) {
    commands.push(cmd);
  }
  const rawArgs = [...((commands.at(-1) as any).rawArgs ?? [])];

  const spliceIndex = rawArgs.findIndex((item: string) =>
    item.startsWith('--'),
  );
  if (spliceIndex === -1) {
    return [];
  }

  const findOption = (flag: string) => {
    const flagName = flag.split('=', 1)[0];
    for (const cmd of commands) {
      const match = cmd.options?.find(
        (o: any) => o.short === flagName || o.long === flagName,
      );
      if (match) {
        return match;
      }
    }
    return undefined;
  };

  const isConsumedOptionValue = (
    prevKeyRaw: string | undefined,
    item: string,
  ) => {
    if (!prevKeyRaw?.startsWith('-') || prevKeyRaw.includes('=')) {
      return false;
    }
    const matchedOption = findOption(prevKeyRaw);
    const keySource = matchedOption?.long ?? prevKeyRaw;
    const previousKey = camelCase(
      keySource.replace(/^--/, '').replace(/^no-/, ''),
    );
    return commands.some((cmd) => {
      const optionValue = cmd.getOptionValue?.(previousKey);
      return Array.isArray(optionValue)
        ? optionValue.includes(item)
        : optionValue === item;
    });
  };

  const remainingPositionals: string[] = Array.isArray(
    (cli as any).processedArgs,
  )
    ? (cli as any).processedArgs.filter(
        (arg: unknown): arg is string =>
          typeof arg === 'string' && !arg.startsWith('-'),
      )
    : [];

  if (remainingPositionals.length > 0) {
    const subcommandNames = new Set(
      [cli.name?.(), ...(cli.aliases?.() ?? [])].filter(Boolean),
    );
    let subcommandArgsStart = 2;
    if (cli.parent && subcommandNames.size > 0) {
      const nameIdx = rawArgs.findIndex(
        (item, idx) =>
          idx >= 2 && idx < spliceIndex && subcommandNames.has(item),
      );
      if (nameIdx !== -1) {
        subcommandArgsStart = nameIdx + 1;
      }
    } else if (rawArgs.length >= 3) {
      subcommandArgsStart = 3;
    }

    for (let i = subcommandArgsStart; i < spliceIndex; i++) {
      const token = rawArgs[i];
      const prev = i > subcommandArgsStart ? rawArgs[i - 1] : undefined;
      if (
        !token.startsWith('-') &&
        !isConsumedOptionValue(prev, token) &&
        remainingPositionals[0] === token &&
        (!prev?.startsWith('-') || Boolean(findOption(prev)))
      ) {
        remainingPositionals.shift();
      }
    }
  }

  return rawArgs
    .splice(spliceIndex)
    .filter((item: string, index: number, array: string[]) => {
      // If the option is consumed by commander.js, then we skip it
      if (findOption(item)) {
        return false;
      }

      // If it's an argument of an option consumed by commander.js, then we
      // skip it too
      const prevKeyRaw = array[index - 1];
      if (isConsumedOptionValue(prevKeyRaw, item)) {
        return false;
      }

      // If it's a positional argument consumed by commander.js after a flag,
      // skip it once (unless it's the value of an unknown flag).
      if (
        !item.startsWith('-') &&
        remainingPositionals[0] === item &&
        (!prevKeyRaw?.startsWith('-') || Boolean(findOption(prevKeyRaw)))
      ) {
        remainingPositionals.shift();
        return false;
      }

      return true;
    });
}

/**
 * Camel-case the given `flag`
 *
 * @param {String} flag
 * @return {String}
 * @api private
 */

function camelCase(flag: string) {
  const words = flag.split('-').filter((word) => word.length > 0);

  if (words.length === 0) {
    return '';
  }

  return words.reduce((str, word) => {
    return str + word[0].toUpperCase() + word.slice(1);
  });
}
