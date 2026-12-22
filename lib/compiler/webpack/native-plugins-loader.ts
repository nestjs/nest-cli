import type { LoaderContext } from 'webpack';
import type { NativeWebpackPlugins } from './native-webpack-plugins.js';

const SOURCE_MAP_COMMENT = /^\/\/# sourceMappingURL=[^\r\n]*/gm;

/** The webpack loader of `NativeWebpackPlugins`, which runs after ts-loader. */
export default function (
  this: LoaderContext<{ host: NativeWebpackPlugins }>,
  content: string,
  sourceMap?: any,
) {
  const { host } = this.getOptions();
  const output = host.getOutput(this.resourcePath);
  host.setVersion(this._module!.buildInfo!, this.resourcePath);
  if (!output) {
    this.callback(null, content, sourceMap);
    return;
  }
  this.callback(
    null,
    output.code.replace(SOURCE_MAP_COMMENT, ''),
    // The one of ts-loader names the file, and has its text.
    sourceMap && output.sourceMap
      ? { ...sourceMap, mappings: JSON.parse(output.sourceMap).mappings }
      : undefined,
  );
}
