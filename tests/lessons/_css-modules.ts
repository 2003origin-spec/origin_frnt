/**
 * Lets a plain `tsx --test` run import a component that imports a CSS module.
 * Next compiles CSS modules; Node cannot read them, so here every class name
 * resolves to itself (`styles.board` is "board"). Import this file first, then
 * load the component with a dynamic import.
 */

import Module from 'node:module';

// tsx compiles these tests to CommonJS, so one require hook covers them.
const extensions = (
  Module as unknown as { _extensions: Record<string, (module: { exports: unknown }) => void> }
)._extensions;
extensions['.css'] = (module) => {
  module.exports = new Proxy(
    {},
    { get: (_target, key) => (key === '__esModule' ? false : String(key)) }
  );
};
