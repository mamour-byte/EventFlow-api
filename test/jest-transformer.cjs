/**
 * Jest transformer built on top of ts-jest that forces CommonJS emission for
 * EVERYTHING it transforms — both our TypeScript sources and the ESM-only
 * `@nestjs/*` packages (whose package.json declares "type": "module").
 *
 * Without `module: 'commonjs'`, `module: nodenext` would preserve ESM syntax for
 * files inside `"type": "module"` packages, and keep `import.meta.url` which is
 * invalid in a CommonJS VM script.
 */
const tsJestModule = require('ts-jest');
const tsJest = tsJestModule.default || tsJestModule;

const OVERRIDES = {
  module: 'commonjs',
  moduleResolution: 'node10',
  resolvePackageJsonExports: false,
  resolvePackageJsonImports: false,
  ignoreDeprecations: '6.0',
  target: 'ES2022',
  allowJs: true,
  declaration: false,
  sourceMap: true,
  inlineSources: true,
  emitDecoratorMetadata: true,
  experimentalDecorators: true,
  esModuleInterop: true,
  allowSyntheticDefaultImports: true,
  resolveJsonModule: true,
  skipLibCheck: true,
  types: ['node', 'jest'],
};

function postProcess(code, filename) {
  if (!filename.endsWith('.js')) return code;
  return code
    .replace(
      /\bimport\.meta\.url\b/g,
      "require('node:url').pathToFileURL(__filename).href",
    )
    .replace(/\bimport\.meta\.dirname\b/g, '__dirname')
    .replace(/\bimport\.meta\.filename\b/g, '__filename')
    // In Jest's CJS VM wrapper `require` already exists as a parameter; declaring
    // `const require = createRequire(...)` would collide with it.
    .replace(/\b(?:const|let|var) require = [^;]*createRequire[^;]*;/g, '');
}

function createTransformer(options) {
  const transformer = tsJest.createTransformer({
    tsconfig: {
      ...OVERRIDES,
      ...options?.tsconfig,
    },
  });

  return {
    process(sourceText, sourcePath, transformOptions) {
      const result = transformer.process(
        sourceText,
        sourcePath,
        transformOptions,
      );
      if (result && typeof result.then === 'function') {
        return result.then((r) => ({
          ...r,
          code: postProcess(r.code, sourcePath),
        }));
      }
      return {
        ...result,
        code: postProcess(result.code, sourcePath),
      };
    },
    getCacheKey(sourceText, sourcePath, transformOptions) {
      const base = transformer.getCacheKey
        ? transformer.getCacheKey(sourceText, sourcePath, transformOptions)
        : '';
      return `eventflow-cjs-meta-v4:${base}`;
    },
  };
}

module.exports = { createTransformer };
