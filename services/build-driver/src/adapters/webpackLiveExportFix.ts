// A workaround for webpack 5.112 and later with ES module output.
//
// webpack's `ESMLiveExportParserPlugin` tags each exported name a module
// declares with `parser.tagVariable(name, liveExportTag, references)`. That
// call uses the default `Tagged` flag. The parser then treats the declared name
// like a free one, so hooks keyed by the name also fire. `ProvidePlugin({ _:
// 'lodash' })` then adds `var _ = require('lodash')` to a module that declares
// `function _`. The build fails with "Identifier '_' has already been declared"
// (stylis, through Emotion), or the module's own function is replaced.
//
// The plugin passes the `Normal` flag for that tag, which keeps the tag and
// marks the name as declared. Other tags are left alone.

const LIVE_EXPORT = 'live export';
const NORMAL_FLAG = 0b010;
const WRAPPED = Symbol('statecraft:live-export-fix');

type Parser = {
  tagVariable: (name: string, tag: unknown, data?: unknown, flags?: number) => void;
  constructor: { VariableInfoFlags?: { Normal?: number } };
  [WRAPPED]?: true;
};

/** Wrap one parser's `tagVariable`. Exported for tests. */
export function fixLiveExportTags(parser: Parser): void {
  if (parser[WRAPPED] || typeof parser.tagVariable !== 'function') return;
  const normal = parser.constructor?.VariableInfoFlags?.Normal ?? NORMAL_FLAG;
  const original = parser.tagVariable;
  parser.tagVariable = function (this: Parser, name, tag, data, flags) {
    const isLiveExport = typeof tag === 'symbol' && tag.description === LIVE_EXPORT;
    return original.call(this, name, tag, data, flags === undefined && isLiveExport ? normal : flags);
  };
  parser[WRAPPED] = true;
}

/** A webpack plugin that applies `fixLiveExportTags` to every JavaScript parser. */
export const liveExportFixPlugin = {
  apply(compiler: any) {
    compiler.hooks.normalModuleFactory.tap('statecraft:live-export-fix', (factory: any) => {
      for (const type of ['javascript/auto', 'javascript/esm', 'javascript/dynamic']) {
        factory.hooks.parser.for(type).tap('statecraft:live-export-fix', fixLiveExportTags);
      }
    });
  },
};
