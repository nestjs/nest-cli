const SIDE_BY_SIDE_TYPESCRIPT =
  'keep TypeScript 6 as "typescript" and install TypeScript 7 next to it: "typescript": "npm:@typescript/typescript6@^6", "@typescript/native": "npm:typescript@^7.1".';

export const CLI_ERRORS = {
  MISSING_TYPESCRIPT: (path: string) =>
    `Could not find TypeScript configuration file "${path}". Please, ensure that you are running this command in the appropriate directory (inside Nest workspace).`,
  WRONG_PLUGIN: (name: string) =>
    `The "${name}" plugin is not compatible with Nest CLI. Neither "after()" nor "before()" nor "afterDeclarations()" function have been provided.`,
  UNSUPPORTED_TYPESCRIPT_VERSION: (version: string) =>
    `The installed TypeScript version (${version}) does not expose a programmatic compiler API that the Nest CLI can use. TypeScript 7.0 ships the "tsc" executable only; TypeScript 7.1+ exposes the native API ("typescript/sync") that the "tsc" builder supports. Please install TypeScript 7.1 or newer, or TypeScript 6 (e.g. "npm i -D typescript@^6").`,
  CLASSIC_API_REQUIRED_ON_NATIVE_TYPESCRIPT: (version: string) =>
    `The installed TypeScript version (${version}) only exposes the native compiler API, and this feature needs the classic one. To use it, ${SIDE_BY_SIDE_TYPESCRIPT}`,
  PLUGIN_API_UNSUPPORTED: (member: string) =>
    `A compiler plugin uses "${member}" of the TypeScript API, which this version of the Nest CLI does not support with TypeScript 7. Please update "@nestjs/cli", and report this at https://github.com/nestjs/nest-cli/issues if that does not help.`,
  PLUGINS_UNKNOWN_ON_NATIVE_TYPESCRIPT: (plugins: string[]) =>
    `With TypeScript 7 alone, only the compiler plugins of "@nestjs/swagger" and "@nestjs/graphql" work, not ${plugins.map((name) => `"${name}"`).join(', ')}. Remove the others, or ${SIDE_BY_SIDE_TYPESCRIPT}`,
  PLUGINS_REDIRECT_UNSUPPORTED: (nodeVersion: string) =>
    `Compiler plugins next to TypeScript 7 alone need Node.js 22.15 or newer (current: ${nodeVersion}). Upgrade Node.js, or ${SIDE_BY_SIDE_TYPESCRIPT}`,
};
